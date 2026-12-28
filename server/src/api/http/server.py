from aiohttp import web

from ...auth import get_authorized_user
from ...config import cfg
from ...tunnel import tunnel_manager


async def get_limit(_request: web.Request):
    return web.json_response(cfg().webserver.max_upload_size_in_bytes)


async def get_tunnel_status(request: web.Request):
    await get_authorized_user(request)
    return web.json_response(
        {
            "enabled": cfg().cloudflare_tunnel.enabled,
            "running": tunnel_manager.running,
            "public_url": tunnel_manager.public_url,
            "error": tunnel_manager.last_error,
        }
    )
