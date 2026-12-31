import { describe, expect, it } from "vitest";

import { toGP } from "../../../../core/geometry";
import type { IShape } from "../../../interfaces/shape";
import { shapesIntersect, sweptShapeIntersects } from "./geometry";

function polygon(points: [number, number][]): IShape {
    const center = points.reduce(
        (sum, point) => ({ x: sum.x + point[0] / points.length, y: sum.y + point[1] / points.length }),
        { x: 0, y: 0 },
    );
    return { points, shadowPoints: points, center } as unknown as IShape;
}

describe("teleport zone geometry", () => {
    it("detects edge contact even when neither center is inside the other shape", () => {
        const zone = polygon([[0, 0], [10, 0], [10, 10], [0, 10]]);
        const token = polygon([[10, 3], [14, 3], [14, 7], [10, 7]]);
        expect(shapesIntersect(zone, token)).toBe(true);
    });

    it("detects overlapping areas", () => {
        const zone = polygon([[0, 0], [10, 0], [10, 10], [0, 10]]);
        const token = polygon([[8, 4], [12, 4], [12, 8], [8, 8]]);
        expect(shapesIntersect(zone, token)).toBe(true);
    });

    it("does not detect separated shapes", () => {
        const zone = polygon([[0, 0], [10, 0], [10, 10], [0, 10]]);
        const token = polygon([[11, 2], [15, 2], [15, 6], [11, 6]]);
        expect(shapesIntersect(zone, token)).toBe(false);
    });

    it("detects a token dragged completely through a zone between frames", () => {
        const zone = polygon([[-1, -5], [1, -5], [1, 5], [-1, 5]]);
        const token = polygon([[9, -2], [13, -2], [13, 2], [9, 2]]);
        expect(sweptShapeIntersects(zone, token, toGP(-11, 0))).toBe(true);
    });
});
