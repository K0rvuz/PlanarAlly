"""Manage an ephemeral Cloudflare Quick Tunnel for a local PlanarAlly server."""

import asyncio
import hashlib
import os
import platform
import re
import stat
import sys
import tempfile
from pathlib import Path

import aiohttp

from ..utils import DATA_DIR

_RELEASE_API = "https://api.github.com/repos/cloudflare/cloudflared/releases/latest"
_URL_RE = re.compile(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com")
_MAX_BINARY_SIZE = 100 * 1024 * 1024


class TunnelError(RuntimeError):
    """Raised when the Cloudflare Tunnel cannot be started."""


class TunnelManager:
    """Download, launch, monitor and stop cloudflared."""

    def __init__(self) -> None:
        self.process: asyncio.subprocess.Process | None = None
        self.public_url: str | None = None
        self.last_error: str | None = None
        self._reader_task: asyncio.Task | None = None
        self._url_ready = asyncio.Event()

    @property
    def running(self) -> bool:
        return self.process is not None and self.process.returncode is None

    def _asset_name(self) -> str:
        system = platform.system().lower()
        machine = platform.machine().lower()
        if system == "windows":
            if machine not in ("amd64", "x86_64"):
                raise TunnelError(f"Unsupported Windows architecture: {machine}")
            return "cloudflared-windows-amd64.exe"
        if system == "linux":
            if machine in ("amd64", "x86_64"):
                return "cloudflared-linux-amd64"
            if machine in ("arm64", "aarch64"):
                return "cloudflared-linux-arm64"
        if system == "darwin":
            if machine in ("amd64", "x86_64"):
                return "cloudflared-darwin-amd64"
            if machine in ("arm64", "aarch64"):
                return "cloudflared-darwin-arm64"
        raise TunnelError(f"Unsupported platform for cloudflared: {system}/{machine}")

    def _binary_path(self) -> Path:
        name = self._asset_name()
        directory = DATA_DIR / "bin"
        directory.mkdir(parents=True, exist_ok=True)
        return directory / name

    async def _download_binary(self, destination: Path) -> None:
        headers = {"User-Agent": "PlanarAlly-Cloudflare-Tunnel", "Accept": "application/vnd.github+json"}
        timeout = aiohttp.ClientTimeout(total=180)
        async with aiohttp.ClientSession(headers=headers, timeout=timeout) as session:
            async with session.get(_RELEASE_API) as response:
                response.raise_for_status()
                release = await response.json()
            asset_name = self._asset_name()
            asset = next((item for item in release.get("assets", []) if item.get("name") == asset_name), None)
            if asset is None:
                raise TunnelError(f"Cloudflare release does not contain {asset_name}")
            async with session.get(asset["browser_download_url"]) as response:
                response.raise_for_status()
                if int(response.headers.get("Content-Length", 0)) > _MAX_BINARY_SIZE:
                    raise TunnelError("The cloudflared download exceeds the allowed size")
                payload = await response.read()
            if not payload or len(payload) > _MAX_BINARY_SIZE:
                raise TunnelError("Invalid cloudflared download size")
            expected_digest = asset.get("digest")
            if expected_digest and expected_digest.startswith("sha256:"):
                actual_digest = hashlib.sha256(payload).hexdigest()
                if actual_digest != expected_digest.removeprefix("sha256:"):
                    raise TunnelError("The downloaded cloudflared binary failed SHA-256 verification")

        # Write atomically so an interrupted download is never used on the next start.
        with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as temporary:
            temporary.write(payload)
            temporary_path = Path(temporary.name)
        temporary_path.replace(destination)
        if os.name != "nt":
            destination.chmod(destination.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

    async def _get_binary(self) -> Path:
        binary = self._binary_path()
        if not binary.is_file() or binary.stat().st_size == 0:
            await self._download_binary(binary)
        return binary

    async def _read_startup_output(self) -> None:
        assert self.process is not None and self.process.stdout is not None
        while True:
            line = await self.process.stdout.readline()
            if not line:
                if self.process.returncode is None:
                    await self.process.wait()
                raise TunnelError("cloudflared exited before providing a public URL")
            decoded = line.decode("utf-8", errors="replace").strip()
            match = _URL_RE.search(decoded)
            if match:
                self.public_url = match.group(0)
                self._url_ready.set()
                return

    async def _monitor_output(self) -> None:
        assert self.process is not None and self.process.stdout is not None
        try:
            async for line in self.process.stdout:
                decoded = line.decode("utf-8", errors="replace").strip()
                match = _URL_RE.search(decoded)
                if match:
                    self.public_url = match.group(0)
                    self._url_ready.set()
        finally:
            if self.process is not None and self.process.returncode is not None:
                self.public_url = None
                self.last_error = f"cloudflared exited unexpectedly with code {self.process.returncode}"

    async def start(self, host: str, port: int, *, use_https: bool = False) -> str:
        if self.running and self.public_url:
            return self.public_url
        if self.process is not None:
            await self.stop()

        self.last_error = None
        self.public_url = None
        self._url_ready = asyncio.Event()
        try:
            binary = await self._get_binary()
            origin = f"{'https' if use_https else 'http'}://127.0.0.1:{port}"
            creation_flags = getattr(asyncio.subprocess, "CREATE_NO_WINDOW", 0) if sys.platform == "win32" else 0
            self.process = await asyncio.create_subprocess_exec(
                str(binary),
                "tunnel",
                "--no-autoupdate",
                "--url",
                origin,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
                creationflags=creation_flags,
            )
            await asyncio.wait_for(self._read_startup_output(), timeout=60)
        except Exception as error:
            self.last_error = str(error)
            await self.stop()
            self.last_error = str(error)
            raise TunnelError(f"Could not establish Cloudflare Tunnel: {error}") from error

        self._reader_task = asyncio.create_task(self._monitor_output())
        assert self.public_url is not None
        return self.public_url

    async def stop(self) -> None:
        process = self.process
        self.public_url = None
        if process is not None and process.returncode is None:
            process.terminate()
            try:
                await asyncio.wait_for(process.wait(), timeout=10)
            except TimeoutError:
                process.kill()
                await process.wait()
        if self._reader_task is not None:
            self._reader_task.cancel()
            try:
                await self._reader_task
            except asyncio.CancelledError:
                pass
            self._reader_task = None
        self.process = None
        self.last_error = None


tunnel_manager = TunnelManager()
