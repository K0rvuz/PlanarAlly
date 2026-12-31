import { reactive } from "vue";
import type { DeepReadonly } from "vue";
import { POSITION, useToast } from "vue-toastification";
import type { ToastID } from "vue-toastification/dist/types/types";

import type { ApiCoreShape } from "../../../../apiTypes";
import SingleButtonToast from "../../../../core/components/toasts/SingleButtonToast.vue";
import type { LocalId } from "../../../../core/id";
import type { Sync } from "../../../../core/models/types";
import { clearExcept, registerSystem } from "../../../../core/systems";
import type { ShapeSystem, SystemClearReason } from "../../../../core/systems/models";
import { getGlobalId, getShape } from "../../../id";
import type { GlobalPoint } from "../../../../core/geometry";
import type { IShape } from "../../../interfaces/shape";
import type { ServerShapeOptions } from "../../../models/shapes";
import { playerSystem } from "../../players";
import type { PlayerId } from "../../players/models";
import { getProperties } from "../../properties/state";
import { locationSettingsState } from "../../settings/location/state";
import { canUse } from "../common";
import { Access, DEFAULT_PERMISSIONS } from "../models";
import type { Permissions } from "../models";

import { getTpZoneShapes, validateTeleport } from "./core";
import { sweptShapeIntersects } from "./geometry";
import {
    sendShapeIsImmediateTeleportZone,
    sendShapeIsTeleportZone,
    sendShapeTeleportZonePermissions,
    sendShapeTeleportZoneTarget,
} from "./emits";
import type { TeleportOptions } from "./models";

const toast = useToast();

type ClientTeleportOptions = TeleportOptions & {
    toastId?: ToastID;
};

const DEFAULT_OPTIONS: () => ClientTeleportOptions = () => ({
    permissions: DEFAULT_PERMISSIONS(),
    immediate: false,
    location: undefined,
    toastId: undefined,
});

interface ReactiveTpState {
    id: LocalId | undefined;
    enabled: boolean;
    permissions?: Permissions;
    immediate: boolean;
    target?: TeleportOptions["location"];
}

class TeleportZoneSystem implements ShapeSystem<{ enabled: boolean; options?: TeleportOptions }> {
    private enabled = new Set<LocalId>();
    private data = new Map<LocalId, ClientTeleportOptions>();
    private cooldowns = new Map<LocalId, number>();
    private teleporting = new Set<LocalId>();
    private readonly cooldownDuration = 2000;

    private _state: ReactiveTpState;

    constructor() {
        this._state = reactive({
            id: undefined,
            enabled: false,
            immediate: false,
        });
    }

    // CORE

    clear(_reason: SystemClearReason, kept: ReadonlySet<LocalId>): void {
        this.dropState();
        clearExcept(this.enabled, kept);
        clearExcept(this.data, kept);
        for (const id of this.cooldowns.keys()) if (!kept.has(id)) this.cooldowns.delete(id);
        for (const id of this.teleporting) if (!kept.has(id)) this.teleporting.delete(id);
    }

    drop(id: LocalId): void {
        this.enabled.delete(id);
        this.data.delete(id);
        this.cooldowns.delete(id);
        this.teleporting.delete(id);
        if (this._state.id === id) {
            this.dropState();
        }
    }

    import(id: LocalId, data: { enabled: boolean; options?: TeleportOptions }): void {
        if (data.enabled) {
            this.enabled.add(id);
        }
        this.data.set(id, { ...DEFAULT_OPTIONS(), ...data.options });
    }

    export(id: LocalId): { enabled: boolean; options?: TeleportOptions } {
        return { enabled: this.enabled.has(id), options: this.data.get(id)! };
    }

    toServerShape(id: LocalId, shape: ApiCoreShape): void {
        const data = this.export(id);
        shape.is_teleport_zone = data.enabled;
    }

    fromServerShape(
        shape: ApiCoreShape,
        serverOptions: Partial<ServerShapeOptions>,
    ): { enabled: boolean; options?: TeleportOptions } {
        return { enabled: shape.is_teleport_zone, options: serverOptions.teleport };
    }

    // REACTIVE

    get state(): DeepReadonly<ReactiveTpState> {
        return this._state;
    }

    loadState(id: LocalId): void {
        this._state.id = id;
        this._state.enabled = this.enabled.has(id);
        const data = this.data.get(id);
        this._state.permissions = data?.permissions;
        this._state.immediate = data?.immediate ?? false;
        this._state.target = data?.location;
    }

    dropState(): void {
        this._state.id = undefined;
    }

    // BEHAVIOUR

    toggle(id: LocalId, enabled: boolean, syncTo: Sync): void {
        if (syncTo.server) {
            const shape = getGlobalId(id);
            if (shape) sendShapeIsTeleportZone({ shape, value: enabled });
        }
        if (this._state.id === id) this._state.enabled = enabled;

        if (enabled) {
            this.enabled.add(id);
        } else {
            this.enabled.delete(id);
        }
    }

    toggleImmediate(id: LocalId, immediate: boolean, syncTo: Sync): void {
        let options = this.data.get(id);
        if (options === undefined) {
            options = DEFAULT_OPTIONS();
            this.data.set(id, options);
        }

        if (syncTo.server) {
            const shape = getGlobalId(id);
            if (shape) sendShapeIsImmediateTeleportZone({ shape, value: immediate });
        }
        if (this._state.id === id) this._state.immediate = immediate;

        options.immediate = immediate;
    }

    isTeleportZone(id: LocalId): boolean {
        return this.enabled.has(id);
    }

    getPermissions(id: LocalId): Permissions | undefined {
        return this.data.get(id)?.permissions;
    }

    setPermissions(id: LocalId, permissions: Permissions, syncTo: Sync): void {
        let options = this.data.get(id);
        if (options === undefined) {
            options = DEFAULT_OPTIONS();
            this.data.set(id, options);
        }

        if (syncTo.server) {
            const shape = getGlobalId(id);
            if (shape) sendShapeTeleportZonePermissions({ shape, value: permissions });
        }
        if (this._state.id === id) this._state.permissions = permissions;
        options.permissions = permissions;
    }

    canUse(id: LocalId, playerId: PlayerId): Access {
        return canUse(id, "tp", playerId);
    }

    setTarget(id: LocalId, target: NonNullable<TeleportOptions["location"]>, syncTo: Sync): void {
        let options = this.data.get(id);
        if (options === undefined) {
            options = DEFAULT_OPTIONS();
            this.data.set(id, options);
        }

        if (syncTo.server) {
            const shape = getGlobalId(id);
            if (shape) sendShapeTeleportZoneTarget({ shape, value: target });
        }
        if (this._state.id === id) this._state.target = target;

        options.location = target;
    }

    async checkTeleport(
        shapes: readonly IShape[],
        previousCenters: ReadonlyMap<LocalId, GlobalPoint> = new Map(),
    ): Promise<void> {
        for (const [tp, options] of this.data.entries()) {
            const shapesToMove: LocalId[] = [];
            const tpShape = getShape(tp);
            if (!this.enabled.has(tp) || tpShape === undefined || options.location === undefined) continue;

            const access = this.canUse(tp, playerSystem.getCurrentPlayerId()!);
            if (access === Access.Disabled) {
                continue;
            }

            for (const shape of shapes) {
                if (
                    shape.id === tp ||
                    this.isCoolingDown(shape.id) ||
                    this.teleporting.has(shape.id) ||
                    getProperties(shape.id)!.isLocked ||
                    locationSettingsState.raw.spawnLocations.value.includes(getGlobalId(shape.id)!)
                )
                    continue;
                if (tpShape.floor?.id !== shape.floorId) continue;

                const previousCenter = previousCenters.get(shape.id) ?? shape.center;
                if (sweptShapeIntersects(tpShape, shape, previousCenter)) {
                    shapesToMove.push(shape.id);
                }
            }

            if (shapesToMove.length > 0) {
                const toZone = options.location.spawnUuid;

                if (options.immediate) {
                    // oxlint-disable-next-line no-await-in-loop
                    await this.performTeleport(access, tp, toZone, shapesToMove);
                } else if (options.toastId === undefined) {
                    options.toastId = toast.info(
                        {
                            component: SingleButtonToast,
                            props: {
                                text: "Teleport Zone",
                                onClick: async () => {
                                    await this.performTeleport(access, tp, toZone, shapesToMove);
                                },
                            },
                        },
                        {
                            position: POSITION.TOP_RIGHT,
                            timeout: false,
                            closeOnClick: false,
                        },
                    );
                    continue;
                }
            } else if (options.toastId !== undefined) {
                const tpShapes = getTpZoneShapes(tp);
                if (tpShapes.length === 0) {
                    toast.dismiss(options.toastId);
                    options.toastId = undefined;
                }
            }
        }
    }

    private async performTeleport(access: Access, tp: LocalId, toZone: ReturnType<NonNullable<ClientTeleportOptions["location"]>["spawnUuid"] extends never ? never : () => never>, shapesToMove: LocalId[]): Promise<void> {
        const eligible = shapesToMove.filter((id) => !this.isCoolingDown(id) && !this.teleporting.has(id));
        if (eligible.length === 0) return;

        // Reserve tokens before awaiting the teleport request to prevent overlapping drag updates
        // from starting duplicate teleports or chaining through another zone.
        for (const id of eligible) {
            this.teleporting.add(id);
            this.startCooldown(id);
        }
        try {
            await validateTeleport(access, tp, toZone as never, eligible);
        } finally {
            for (const id of eligible) this.teleporting.delete(id);
        }
    }

    private isCoolingDown(id: LocalId): boolean {
        const expiresAt = this.cooldowns.get(id);
        if (expiresAt === undefined) return false;
        if (expiresAt > Date.now()) return true;
        this.cooldowns.delete(id);
        return false;
    }

    private startCooldown(id: LocalId): void {
        this.cooldowns.set(id, Date.now() + this.cooldownDuration);
    }
}

export const teleportZoneSystem = new TeleportZoneSystem();
registerSystem("tp", teleportZoneSystem, true);
