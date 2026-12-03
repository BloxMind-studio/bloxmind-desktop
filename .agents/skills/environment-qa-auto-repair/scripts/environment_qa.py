"""Professional 3D environment QA & auto-repair.

Works inside Blender through bpy when available, and as a pure scene-data checker otherwise, so the
detection and repair logic can be tested without launching Blender. Nothing is simplified or
deleted; repairs are minimal, logged, and re-validated.

Object schema (list of dicts):
  name, kind ("building"|"road"|"sidewalk"|"sign"|"door"|"terrain"|"street_furniture"|"floor"|"wall"|"furniture"),
  min:[x,y,z], max:[x,y,z],
  material, front_normal:[x,y,z], view_direction:[x,y,z],
  intentional: bool, ground_y: float
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass, field

try:  # pragma: no cover - only present inside Blender
    import bpy  # type: ignore
except Exception:  # pragma: no cover
    bpy = None

EPS = 1e-3
CLEARANCE = 1.0

SEVERITY = {"critical": 3, "high": 2, "medium": 1, "low": 0}


def _v(value, default=(0.0, 0.0, 0.0)):
    if value is None:
        return default
    return tuple(float(x) for x in value)


def _dot(a, b):
    return sum(x * y for x, y in zip(a, b))


def _overlaps(a_min, a_max, b_min, b_max, eps=EPS):
    return all(min(a_max[i], b_max[i]) - max(a_min[i], b_min[i]) > eps for i in range(3))


def _contains(outer_min, outer_max, inner_min, inner_max):
    return all(inner_min[i] >= outer_min[i] - EPS and inner_max[i] <= outer_max[i] + EPS for i in range(3))


@dataclass
class Issue:
    kind: str
    severity: str
    objects: list
    detail: str
    safe_fix: dict | None = None


@dataclass
class Scene:
    objects: list = field(default_factory=list)
    ground_y: float = 0.0


def _kind(obj):
    return str(obj.get("kind", "furniture")).lower()


def _name(obj):
    return obj.get("name", _kind(obj))


def audit(scene: Scene | list) -> list[Issue]:
    objects = scene.objects if isinstance(scene, Scene) else scene
    ground_y = scene.ground_y if isinstance(scene, Scene) else 0.0
    issues: list[Issue] = []

    def find(kind):
        return [o for o in objects if _kind(o) == kind]

    buildings = find("building")
    roads = find("road")
    sidewalks = find("sidewalk")

    # Building-road / building-sidewalk / building-building intersections. Not every overlap is
    # wrong, but a building volume crossing a road or another building is a defect.
    for building in buildings:
        bmin, bmax = _v(building["min"]), _v(building["max"])
        for other in roads + sidewalks:
            omin, omax = _v(other["min"]), _v(other["max"])
            if _overlaps(bmin, bmax, omin, omax):
                issues.append(
                    Issue(
                        "building_intersection",
                        "critical",
                        [_name(building), _name(other)],
                        f"{_name(building)} intersects {_name(other)}.",
                        {"type": "move_min", "object": _name(building), "clearance": CLEARANCE},
                    )
                )
        for other in buildings:
            if other is building or other.get("intentional"):
                continue
            omin, omax = _v(other["min"]), _v(other["max"])
            if _overlaps(bmin, bmax, omin, omax):
                issues.append(
                    Issue("building_intersection", "high", [_name(building), _name(other)], f"{_name(building)} overlaps {_name(other)}.", {"type": "move_min", "object": _name(building), "clearance": CLEARANCE})
                )

    # Door embedded inside a building, not on an accessible exterior facade.
    for door in find("door"):
        dmin, dmax = _v(door["min"]), _v(door["max"])
        center = tuple((dmin[i] + dmax[i]) / 2 for i in range(3))
        for building in buildings:
            bmin, bmax = _v(building["min"]), _v(building["max"])
            if _contains(bmin, bmax, dmin, dmax):
                issues.append(Issue("buried_entrance", "critical", [_name(door), _name(building)], f"{_name(door)} is embedded inside {_name(building)}.", {"type": "move_door_exterior", "object": _name(door), "clearance": CLEARANCE}))
            elif not _on_exterior_facade(dmin, dmax, bmin, bmax):
                issues.append(Issue("entrance_access", "high", [_name(door), _name(building)], f"{_name(door)} isn't on an accessible exterior facade.", {"type": "move_door_exterior", "object": _name(door), "clearance": CLEARANCE}))
        # entrance blocked by wall
        for building in buildings:
            bmin, bmax = _v(building["min"]), _v(building["max"])
            if _overlaps(dmin, dmax, bmin, bmax) and not _on_exterior_facade(dmin, dmax, bmin, bmax):
                issues.append(Issue("blocked_entrance", "critical", [_name(door), _name(building)], f"{_name(door)} is blocked by {_name(building)}.", {"type": "move_door_exterior", "object": _name(door), "clearance": CLEARANCE}))
        _ = center

    # Signage orientation. Every sign needs a clearly defined viewing direction.
    for sign in find("sign"):
        front = _v(sign.get("front_normal"), (0.0, 0.0, 1.0))
        view = _v(sign.get("view_direction"), front)
        if math.sqrt(_dot(view, view)) < EPS:
            issues.append(Issue("orientation", "high", [_name(sign)], "Sign has no defined viewing direction.", {"type": "set_view", "object": _name(sign), "view": list(front)}))
        elif _dot(front, view) < -0.5:
            issues.append(Issue("reversed_signage", "critical", [_name(sign)], f"{_name(sign)} front faces away from intended viewer.", {"type": "flip_normal", "object": _name(sign)}))
        elif _dot(front, view) < 0.5:
            issues.append(Issue("orientation", "high", [_name(sign)], f"{_name(sign)} isn't clearly aligned to intended viewing direction.", {"type": "flip_normal", "object": _name(sign)}))
        # embedded in wall
        smin, smax = _v(sign["min"]), _v(sign["max"])
        for building in buildings:
            bmin, bmax = _v(building["min"]), _v(building["max"])
            if _contains(bmin, bmax, smin, smax):
                issues.append(Issue("embedded_signage", "high", [_name(sign), _name(building)], f"{_name(sign)} is inside {_name(building)}.", {"type": "move_sign_out", "object": _name(sign), "clearance": CLEARANCE}))
                break

    # Z-fighting: nearly coplanar overlapping surfaces with different materials.
    for i, a in enumerate(objects):
        for b in objects[i + 1 :]:
            if a.get("material") == b.get("material"):
                continue
            amin, amax = _v(a["min"]), _v(a["max"])
            bmin, bmax = _v(b["min"]), _v(b["max"])
            if not _overlaps(amin, amax, bmin, bmax, eps=0.0):
                continue
            shared_axis = _shared_plane(amin, amax, bmin, bmax)
            if shared_axis is not None:
                issues.append(Issue("z_fighting", "high", [_name(a), _name(b)], f"{_name(a)} and {_name(b)} share nearly coplanar surfaces with different materials.", {"type": "offset_layer", "object": _name(b), "distance": EPS, "axis": shared_axis}))
            elif _overlaps(amin, amax, bmin, bmax):
                issues.append(Issue("overlapping_surface", "medium", [_name(a), _name(b)], f"{_name(a)} and {_name(b)} overlap.", None))

    # Floating / buried objects.
    for obj in objects:
        if obj.get("intentional") or _kind(obj) in {"wall", "floor", "terrain"}:
            continue
        omin, omax = _v(obj["min"]), _v(obj["max"])
        g = float(obj.get("ground_y", ground_y))
        if omin[1] > g + EPS and not _touches_other(obj, objects):
            issues.append(Issue("floating", "high", [_name(obj)], f"{_name(obj)} is floating.", {"type": "drop_to_ground", "object": _name(obj), "ground_y": g}))
        if omax[1] < g - EPS:
            issues.append(Issue("buried", "medium", [_name(obj)], f"{_name(obj)} is buried below ground.", {"type": "lift_to_ground", "object": _name(obj), "ground_y": g}))

    # Road/sidewalk connectivity.
    for road in roads:
        if not sidewalks and not any(_overlaps(_v(road["min"]), _v(road["max"]), _v(s["min"]), _v(s["max"]), eps=-0.5) for s in sidewalks):
            issues.append(Issue("road_sidewalk", "medium", [_name(road)], f"{_name(road)} has no connecting sidewalk.", None))
    issues.sort(key=lambda issue: SEVERITY.get(issue.severity, 0), reverse=True)
    return issues


def _shared_plane(amin, amax, bmin, bmax):
    for axis in range(3):
        if abs(amax[axis] - bmin[axis]) <= EPS or abs(amin[axis] - bmax[axis]) <= EPS or abs(amin[axis] - bmin[axis]) <= EPS:
            return axis
    return None


def _on_exterior_facade(dmin, dmax, bmin, bmax):
    # A door/sign counts as exterior if it touches a building face without being inside it.
    touches = any(abs(dmin[i] - bmax[i]) <= CLEARANCE or abs(dmax[i] - bmin[i]) <= CLEARANCE or abs(dmin[i] - bmin[i]) <= CLEARANCE or abs(dmax[i] - bmax[i]) <= CLEARANCE for i in range(3))
    inside = _contains(bmin, bmax, dmin, dmax)
    return touches and not inside


def _touches_other(obj, objects):
    omin, omax = _v(obj["min"]), _v(obj["max"])
    for other in objects:
        if other is obj:
            continue
        tmin, tmax = _v(other["min"]), _v(other["max"])
        if _overlaps(omin, omax, tmin, tmax, eps=-0.1):
            return True
    return False


def apply_repairs(scene, repairs):
    objects = scene.objects if isinstance(scene, Scene) else scene
    by_name = {_name(o): o for o in objects}
    log = []
    for repair in repairs:
        obj = by_name.get(repair.get("object"))
        if obj is None:
            continue
        kind = repair.get("type")
        omin, omax = _v(obj["min"]), _v(obj["max"])
        if kind == "flip_normal":
            front = _v(obj.get("front_normal"), (0.0, 0.0, 1.0))
            obj["front_normal"] = [-x for x in front]
        elif kind == "set_view":
            obj["view_direction"] = list(repair.get("view", (0.0, 0.0, 1.0)))
        elif kind == "move_door_exterior" or kind == "move_sign_out":
            obj["min"], obj["max"] = _move_exterior(omin, omax, obj, by_name)
        elif kind == "offset_layer":
            axis = int(repair.get("axis", 1))
            dist = float(repair.get("distance", EPS))
            obj["min"][axis] += dist
            obj["max"][axis] += dist
        elif kind == "drop_to_ground":
            delta = float(repair.get("ground_y", 0.0)) - omin[1]
            obj["min"][1] += delta
            obj["max"][1] += delta
        elif kind == "lift_to_ground":
            delta = float(repair.get("ground_y", 0.0)) - omax[1]
            obj["min"][1] += delta
            obj["max"][1] += delta
        elif kind == "move_min":
            _separate_from_others(obj, objects, float(repair.get("clearance", CLEARANCE)))
        else:
            continue
        log.append({"object": _name(obj), "type": kind, "reason": repair.get("reason")})
    return log


def _move_exterior(omin, omax, obj, by_name):
    # Push a door/sign out to just outside its building's nearest face.
    candidates = [o for name, o in by_name.items() if _kind(o) == "building" and name != _name(obj)]
    best = None
    for building in candidates:
        bmin, bmax = _v(building["min"]), _v(building["max"])
        for axis in range(3):
            for target, side in ((bmax[axis] + CLEARANCE, 1), (bmin[axis] - CLEARANCE - (omax[axis] - omin[axis]), -1)):
                dist = abs(((omin[axis] + omax[axis]) / 2) - target)
                if best is None or dist < best[0]:
                    best = (dist, axis, side, target, omin, omax)
    if best is None:
        return [list(omin), list(omax)]
    _, axis, _side, target, omin, omax = best
    size = omax[axis] - omin[axis]
    new_min, new_max = list(omin), list(omax)
    if target >= omin[axis]:
        new_min[axis] = target
        new_max[axis] = target + size
    else:
        new_max[axis] = target + size
        new_min[axis] = target
    return [new_min, new_max]


def _separate_from_others(obj, objects, clearance):
    omin, omax = _v(obj["min"]), _v(obj["max"])
    best = None  # (shift, axis, sign)
    for other in objects:
        if other is obj:
            continue
        tmin, tmax = _v(other["min"]), _v(other["max"])
        if not _overlaps(omin, omax, tmin, tmax):
            continue
        # Keep a building on the ground; separate horizontally from roads and other structures.
        axes = (0, 2) if _kind(obj) == "building" or _kind(other) == "road" or _kind(other) == "sidewalk" else range(3)
        for axis in axes:
            if min(omax[axis], tmax[axis]) - max(omin[axis], tmin[axis]) <= EPS:
                continue
            shift_right = (tmax[axis] + clearance) - omin[axis]
            shift_left = omax[axis] - (tmin[axis] - clearance)
            for shift, sign in ((shift_right, 1), (shift_left, -1)):
                if shift >= -EPS and (best is None or shift < best[0]):
                    best = (max(shift, 0.0), axis, sign)
    if best is None:
        return
    shift, axis, sign = best
    obj["min"][axis] += sign * shift
    obj["max"][axis] += sign * shift


def run_repair_loop(scene, max_iterations=4):
    repair_log = []
    for _ in range(max_iterations):
        issues = audit(scene)
        blocking = [i for i in issues if i.severity in {"critical", "high"} and i.safe_fix]
        if not blocking:
            break
        repairs = [{**(i.safe_fix or {}), "reason": i.kind} for i in blocking]
        repair_log.extend(apply_repairs(scene, repairs))
    final = audit(scene)
    return scene, repair_log, final


def report(scene) -> dict:
    issues = audit(scene)
    return {
        "issue_count": len(issues),
        "critical": sum(i.severity == "critical" for i in issues),
        "high": sum(i.severity == "high" for i in issues),
        "issues": [i.__dict__ for i in issues],
    }


def _from_blender():  # pragma: no cover - needs Blender
    if bpy is None:
        return Scene(objects=[])
    objects = []
    for obj in bpy.context.scene.objects:
        if obj.type != "MESH":
            continue
        mn = [min(v.co[i] for v in obj.data.vertices) for i in range(3)]
        mx = [max(v.co[i] for v in obj.data.vertices) for i in range(3)]
        origin = obj.matrix_world.translation
        objects.append({"name": obj.name, "kind": obj.get("qa_kind", "furniture"), "min": [origin.x + mn[0], origin.y + mn[1], origin.z + mn[2]], "max": [origin.x + mx[0], origin.y + mx[1], origin.z + mx[2]], "material": obj.active_material.name if obj.active_material else "", "front_normal": list(obj.matrix_world.col[2][:3]), "intentional": bool(obj.get("qa_intentional", False))})
    return Scene(objects=objects)


def main():
    scene = _from_blender()
    _, log, final = run_repair_loop(scene)
    print(json.dumps({"repairs": log, "final": [i.__dict__ for i in final]}, indent=2))


if __name__ == "__main__":
    main()
