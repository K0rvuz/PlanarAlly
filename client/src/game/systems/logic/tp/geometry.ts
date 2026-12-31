import type { GlobalPoint } from "../../../../core/geometry";
import type { IShape } from "../../../interfaces/shape";

type Point = [number, number];

const EPSILON = 1e-7;

function cross(a: Point, b: Point, c: Point): number {
    return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function onSegment(p: Point, a: Point, b: Point): boolean {
    return (
        Math.abs(cross(a, b, p)) <= EPSILON &&
        p[0] >= Math.min(a[0], b[0]) - EPSILON &&
        p[0] <= Math.max(a[0], b[0]) + EPSILON &&
        p[1] >= Math.min(a[1], b[1]) - EPSILON &&
        p[1] <= Math.max(a[1], b[1]) + EPSILON
    );
}

function segmentsIntersect(a: Point, b: Point, c: Point, d: Point): boolean {
    const abC = cross(a, b, c);
    const abD = cross(a, b, d);
    const cdA = cross(c, d, a);
    const cdB = cross(c, d, b);
    if (((abC > EPSILON && abD < -EPSILON) || (abC < -EPSILON && abD > EPSILON)) &&
        ((cdA > EPSILON && cdB < -EPSILON) || (cdA < -EPSILON && cdB > EPSILON))) return true;
    return onSegment(c, a, b) || onSegment(d, a, b) || onSegment(a, c, d) || onSegment(b, c, d);
}

function pointInPolygon(point: Point, polygon: Point[]): boolean {
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const a = polygon[i]!;
        const b = polygon[j]!;
        if (onSegment(point, a, b)) return true;
        if ((a[1] > point[1]) !== (b[1] > point[1]) &&
            point[0] < ((b[0] - a[0]) * (point[1] - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
    }
    return inside;
}

function polygonsIntersect(a: Point[], b: Point[]): boolean {
    if (a.length < 2 || b.length < 2) return false;
    if (a.some((p) => pointInPolygon(p, b)) || b.some((p) => pointInPolygon(p, a))) return true;
    for (let i = 0; i < a.length; i++) {
        for (let j = 0; j < b.length; j++) {
            if (segmentsIntersect(a[i]!, a[(i + 1) % a.length]!, b[j]!, b[(j + 1) % b.length]!)) return true;
        }
    }
    return false;
}

function shapePolygon(shape: IShape): Point[] {
    // Accessing points first forces lazy geometry caches to refresh after moves.
    // shadowPoints alone does not trigger updatePoints() and may otherwise be
    // empty or describe the shape's previous position.
    const points = shape.points;
    const perimeter = shape.shadowPoints.length > 2 ? shape.shadowPoints : points;
    return perimeter.map(([x, y]) => [x, y]);
}

export function shapesIntersect(a: IShape, b: IShape): boolean {
    return polygonsIntersect(shapePolygon(a), shapePolygon(b));
}

export function sweptShapeIntersects(zone: IShape, moving: IShape, previousCenter: GlobalPoint): boolean {
    const zonePolygon = shapePolygon(zone);
    const current = shapePolygon(moving);
    if (polygonsIntersect(current, zonePolygon)) return true;

    const dx = previousCenter.x - moving.center.x;
    const dy = previousCenter.y - moving.center.y;
    if (Math.abs(dx) < EPSILON && Math.abs(dy) < EPSILON) return false;

    const previous = current.map(([x, y]) => [x + dx, y + dy] as Point);
    if (polygonsIntersect(previous, zonePolygon)) return true;

    // Sweep every perimeter edge along the movement vector. The resulting
    // quads cover the complete path, including fast drags across a thin zone.
    for (let i = 0; i < current.length; i++) {
        const next = (i + 1) % current.length;
        const sweptQuad = [previous[i]!, previous[next]!, current[next]!, current[i]!];
        if (polygonsIntersect(sweptQuad, zonePolygon)) return true;
    }
    return false;
}
