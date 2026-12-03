"""Blender side of the BloxMind geometry fixer skill.

Run from the Blender MCP session (interactive GUI, one persistent process):

    import sys
    sys.path.insert(0, SKILL_SCRIPTS_DIRECTORY)
    from blender_geometry_audit import audit
    __result__ = audit(apply=False)          # inspect first, never mutate
    # only after reviewing the returned issues and repairs:
    __result__ = audit(apply=True, issue_ids=[...])

The module changes no geometry unless apply=True. Repairs are allowlisted and validated; if a
repair introduces a new critical issue or changes an intentional object, the scene is restored.
"""

from __future__ import annotations

import hashlib
import json
from collections import defaultdict

import bmesh
import bpy
from mathutils import Vector
from mathutils.bvhtree import BVHTree

EPS = 1e-4
LAYER_STEP = 0.001
CRITICAL = {"z_fighting", "normal"}


def _rounded(point, eps=EPS):
    return tuple(round(component / eps) for component in point)


def _plane(points):
    a, b, c = points[0], points[1], points[2]
    normal = (b - a).cross(c - a)
    if normal.length < eps_length():
        return None
    normal.normalize()
    # Canonical winding so a flipped copy still compares equal.
    if normal.x < 0 or (abs(normal.x) < EPS and normal.y < 0):
        normal = -normal
    return normal, normal.dot(a)


def eps_length():
    return 1e-8


def _bounds(points):
    return (
        Vector(min(point[axis] for point in points) for axis in range(3)),
        Vector(max(point[axis] for point in points) for axis in range(3)),
    )


def _overlaps(a, b):
    left_min, left_max = a
    right_min, right_max = b
    for axis in range(3):
        a_flat = left_max[axis] - left_min[axis] <= EPS
        b_flat = right_max[axis] - right_min[axis] <= EPS
        if a_flat or b_flat:
            if abs(left_min[axis] - right_min[axis]) > EPS:
                return False
        elif min(left_max[axis], right_max[axis]) - max(left_min[axis], right_min[axis]) <= EPS:
            return False
    return True


def _same_plane(a, b):
    if a is None or b is None:
        return False
    return abs(a[0].dot(b[0]) - 1.0) < 1e-3 and abs(a[1] - b[1]) < 1e-3


def _material_info(obj, face):
    slot = obj.material_slots[face.material_index] if face.material_index < len(obj.material_slots) else None
    material = slot.material if slot else None
    if material is None:
        return "", 0.0
    alpha = getattr(material, "diffuse_color", Vector((1, 1, 1, 1)))[3]
    blend = getattr(material, "surface_render_method", getattr(material, "blend_method", "OPAQUE"))
    transparency = 0.0 if blend == "OPAQUE" else max(0.0, 1.0 - float(alpha))
    return material.name, transparency


def _intentional(obj):
    return bool(obj.get("zfix_intentional", False)) or obj.name.startswith("keep_")


def _layer(obj, bm, face):
    layer = bm.faces.layers.int.get("zfix_layer")
    if layer is not None:
        return int(face[layer])
    return int(obj.get("zfix_layer", 0))


def _collect(object_names=None):
    selected = set(object_names) if object_names else None
    entries = []
    for obj in bpy.context.scene.objects:
        if obj.type != "MESH" or (selected is not None and obj.name not in selected):
            continue
        mesh = obj.data
        bm = bmesh.new()
        bm.from_mesh(mesh)
        bm.faces.ensure_lookup_table()
        faces = []
        for face in bm.faces:
            world = [obj.matrix_world @ vert.co for vert in face.verts]
            material, transparency = _material_info(obj, face)
            faces.append(
                {
                    "face": face,
                    "world": world,
                    "plane": _plane(world),
                    "bounds": _bounds(world),
                    "key": tuple(sorted(_rounded(point) for point in world)),
                    "material": material,
                    "transparency": transparency,
                    "layer": _layer(obj, bm, face),
                    "object_name": obj.name,
                }
            )
        entries.append(
            {
                "object": obj,
                "bm": bm,
                "mesh": mesh,
                "faces": faces,
                "intentional": _intentional(obj),
                "bounds": _bounds([point for face in faces for point in face["world"]]) if faces else None,
            }
        )
    return entries


def _release(entries):
    for entry in entries:
        entry["bm"].free()


def _issue(kind, severity, objects, faces, detail, **extra):
    result = {
        "id": f"{kind}:{','.join(objects)}:{','.join(str(face) for face in faces)}",
        "type": kind,
        "severity": severity,
        "objects": objects,
        "faces": faces,
        "detail": detail,
    }
    result.update(extra)
    return result


def _detect(entries):
    issues = []
    all_faces = [
        (entry, face)
        for entry in entries
        for face in entry["faces"]
    ]

    # Duplicate vertices, duplicate/coplanar faces, transparency conflicts, z-fighting.
    for index, left_entry in enumerate(entries):
        buckets = defaultdict(list)
        for face in left_entry["faces"]:
            for point in face["world"]:
                buckets[_rounded(point)].append(face)
        for key, group in buckets.items():
            if len(group) > 1 and not left_entry["intentional"]:
                issues.append(
                    _issue(
                        "duplicate_vertex",
                        "warning",
                        [left_entry["object"].name],
                        [face["face"].index for face in group],
                        f"{len(group)} vertices at {key} in {left_entry['object'].name}.",
                    )
                )

    for i, (left_entry, left) in enumerate(all_faces):
        for right_entry, right in all_faces[i + 1 :]:
            if not _same_plane(left["plane"], right["plane"]) or not _overlaps(left["bounds"], right["bounds"]):
                continue
            names = [left_entry["object"].name, right_entry["object"].name]
            face_ids = [left["face"].index, right["face"].index]
            if left["key"] == right["key"]:
                issues.append(
                    _issue("duplicate_face", "warning", list(dict.fromkeys(names)), face_ids,
                           "Faces occupy exactly the same space.")
                )
            elif left["transparency"] > 0 or right["transparency"] > 0:
                issues.append(
                    _issue("transparency", "warning", list(dict.fromkeys(names)), face_ids,
                           "Transparent overlapping surfaces have unreliable render order.")
                )
            elif left["layer"] != right["layer"]:
                above, below = (left, right) if left["layer"] > right["layer"] else (right, left)
                issues.append(
                    _issue("z_fighting", "critical", list(dict.fromkeys(names)), face_ids,
                           "Deliberately layered faces share a plane.",
                           safe_layer_offset={"above": above["face"].index,
                                              "below": below["face"].index,
                                              "distance": LAYER_STEP,
                                              "above_object": above["object_name"]})
                )
            elif not left_entry["intentional"] and not right_entry["intentional"]:
                issues.append(
                    _issue("z_fighting", "critical", list(dict.fromkeys(names)), face_ids,
                           "Two surfaces compete for the same depth.")
                )
            else:
                issues.append(
                    _issue("coplanar", "info", list(dict.fromkeys(names)), face_ids,
                           "Intentional layered surfaces share a plane.")
                )

    # Mesh intersections between separate objects, using BVH rather than face pairs.
    trees = {}
    for entry in entries:
        if entry["faces"]:
            trees[entry["object"].name] = BVHTree.FromBMesh(entry["bm"], epsilon=EPS)
    names = list(trees)
    for i, left_name in enumerate(names):
        for right_name in names[i + 1 :]:
            left_entry = next(entry for entry in entries if entry["object"].name == left_name)
            right_entry = next(entry for entry in entries if entry["object"].name == right_name)
            if left_entry["intentional"] or right_entry["intentional"]:
                continue
            if not _overlaps(left_entry["bounds"], right_entry["bounds"]):
                continue
            if trees[left_name].overlap(trees[right_name]):
                issues.append(
                    _issue("intersection", "warning", [left_name, right_name], [],
                           "Two meshes occupy the same volume.")
                )

    # Inverted and inconsistent normals.
    for entry in entries:
        for face in entry["faces"]:
            plane = face["plane"]
            if plane is None:
                continue
            geometric = plane[0]
            explicit = face["face"].normal
            if explicit.length > 0 and explicit.dot(geometric) < -0.9:
                issues.append(
                    _issue("normal", "critical", [entry["object"].name], [face["face"].index],
                           "Face normal points opposite the geometric normal.")
                )

    # Floating geometry: nothing at ground level and no contact with any other object.
    grounded = set()
    for entry in entries:
        if entry["bounds"] and abs(entry["bounds"][0].z) <= EPS:
            grounded.add(entry["object"].name)
    for issue in issues:
        for name in issue["objects"]:
            grounded.add(name)
    for entry in entries:
        if not entry["intentional"] and entry["faces"] and entry["object"].name not in grounded:
            issues.append(
                _issue("floating", "info", [entry["object"].name], [],
                       "Object is disconnected from the ground and from other geometry.")
            )

    return issues


def _snapshot(entries):
    return [
        {
            "name": entry["object"].name,
            "matrix": tuple(round(value, 6) for row in entry["object"].matrix_world for value in row),
            "vertices": [tuple(vert.co) for vert in entry["mesh"].vertices],
            "faces": [tuple(poly.vertices) for poly in entry["mesh"].polygons],
            "materials": [slot.material.name if slot.material else None for slot in entry["object"].material_slots],
        }
        for entry in entries
    ]


def _restore(snapshot):
    by_name = {entry["name"]: entry for entry in snapshot}
    for name, state in by_name.items():
        obj = bpy.data.objects.get(name)
        if obj is None:
            continue
        flat = state["matrix"]
        obj.matrix_world = [flat[index : index + 4] for index in range(0, 16, 4)]
        mesh = obj.data
        bm = bmesh.new()
        bm.from_mesh(mesh)
        bm.clear()
        for coords in state["vertices"]:
            bm.verts.new(coords)
        bm.verts.ensure_lookup_table()
        for indices in state["faces"]:
            try:
                bm.faces.new([bm.verts[index] for index in indices])
            except ValueError:
                pass
        bm.to_mesh(mesh)
        bm.free()
        mesh.update()


def _object_signature(obj):
    return (
        tuple(round(value, 6) for row in obj.matrix_world for value in row),
        tuple(slot.material.name if slot.material else None for slot in obj.material_slots),
        len(obj.data.vertices),
        len(obj.data.polygons),
    )


def _mesh_hash(obj):
    payload = json.dumps(
        {
            "vertices": [[round(value, 6) for value in vert.co] for vert in obj.data.vertices],
            "faces": [list(poly.vertices) for poly in obj.data.polygons],
            "materials": [slot.material.name if slot.material else None for slot in obj.material_slots],
        },
        sort_keys=True,
    )
    return hashlib.sha256(payload.encode()).hexdigest()


def _plan(entries, issues, allowed_ids):
    by_name = {entry["object"].name: entry for entry in entries}
    repairs = []
    for issue in issues:
        if allowed_ids is not None and issue["id"] not in allowed_ids:
            continue
        kind = issue["type"]
        name = issue["objects"][0] if issue["objects"] else ""
        entry = by_name.get(name)
        if kind == "duplicate_face" and entry and not entry["intentional"] and len(entry["faces"]) > 1:
            face_id = issue["faces"][1] if len(issue["faces"]) > 1 else issue["faces"][0]
            repairs.append({"type": "remove_duplicate_face", "object": name, "face": face_id})
        elif kind == "duplicate_vertex" and entry and not entry["intentional"]:
            repairs.append({"type": "remove_duplicate_vertices", "object": name, "distance": EPS})
        elif kind == "normal" and entry and not entry["intentional"]:
            repairs.append({"type": "recalculate_normals", "object": name, "face": issue["faces"][0]})
        elif kind == "z_fighting" and issue.get("safe_layer_offset"):
            offset = issue["safe_layer_offset"]
            repairs.append(
                {
                    "type": "offset_layer",
                    "object": offset.get("above_object") or name,
                    "face": offset["above"],
                    "distance": offset["distance"],
                }
            )
        elif kind == "duplicate_object" and not issue.get("intentional") and len(issue["objects"]) == 2:
            keep, remove = issue["objects"]
            keep_entry, remove_entry = by_name.get(keep), by_name.get(remove)
            if (
                keep_entry and remove_entry
                and not keep_entry["intentional"] and not remove_entry["intentional"]
                and not remove_entry["object"].children
                and not remove_entry["object"].constraints
                and _mesh_hash(keep_entry["object"]) == _mesh_hash(remove_entry["object"])
                and _object_signature(keep_entry["object"])[1] == _object_signature(remove_entry["object"])[1]
            ):
                repairs.append({"type": "merge_duplicate_object", "object": keep, "remove": remove})
            else:
                repairs.append({"type": "manual", "object": remove, "note": "duplicate needs manual review"})
        else:
            repairs.append(
                {"type": "manual", "object": name, "note": f"{kind} has no safe automatic repair"}
            )
    return repairs


def _apply(entries, repairs):
    by_name = {entry["object"].name: entry for entry in entries}
    applied = []
    for repair in repairs:
        kind = repair["type"]
        entry = by_name.get(repair["object"])
        if kind == "manual":
            continue
        if kind == "merge_duplicate_object":
            victim = by_name.get(repair["remove"])
            if victim and victim["object"].name in bpy.data.objects:
                bpy.data.objects.remove(victim["object"], do_unlink=True)
                applied.append(repair)
            continue
        if entry is None:
            continue
        bm = entry["bm"]
        if kind == "remove_duplicate_face":
            target = bm.faces.get(repair["face"])
            if target is not None:
                bm.faces.remove(target)
                applied.append(repair)
        elif kind == "remove_duplicate_vertices":
            bmesh.ops.remove_doubles(bm, verts=list(bm.verts), dist=repair["distance"])
            applied.append(repair)
        elif kind == "recalculate_normals":
            bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
            applied.append(repair)
        elif kind == "offset_layer":
            target = bm.faces.get(repair["face"])
            if target is not None:
                normal = target.normal.normalized()
                for vert in target.verts:
                    vert.co += normal * repair["distance"]
                applied.append(repair)
    for entry in entries:
        if entry["object"].name in bpy.data.objects:
            entry["bm"].to_mesh(entry["mesh"])
            entry["mesh"].update()
    return applied


def _validate(before, after, snapshot, applied, object_names=None):
    critical_before = sum(issue["severity"] == "critical" for issue in before)
    critical_after = sum(issue["severity"] == "critical" for issue in after)
    before_keys = {issue["id"] for issue in before}
    introduced = [issue for issue in after if issue["id"] not in before_keys]
    removed = {repair.get("remove") for repair in applied}
    preserved = all(
        state["name"] in bpy.data.objects
        and _object_signature(bpy.data.objects[state["name"]]) == (
            state["matrix"], state["materials"], len(state["vertices"]), len(state["faces"])
        )
        for state in (snapshot or [])
        if state["name"] not in removed
        and bpy.data.objects[state["name"]].get("zfix_intentional", False)
    )
    return {
        "passed": not introduced and critical_after <= critical_before and preserved,
        "remaining": after,
        "introduced": introduced,
        "preserved_intentional": preserved,
    }


def audit(apply=False, issue_ids=None, include_all=False, object_names=None, epsilon=EPS):
    """Inspect, optionally repair, then reinspect. Returns a JSON-serializable report.

    Pass object_names for incremental checks of only the geometry just generated or changed.
    """
    global EPS
    EPS = float(epsilon) if epsilon else EPS
    entries = _collect(object_names)
    try:
        before = _detect(entries)
        relevant = before if include_all else [issue for issue in before if issue["severity"] in CRITICAL or issue["type"] in {"duplicate_face", "duplicate_vertex", "duplicate_object"}]
        repairs = _plan(entries, relevant, set(issue_ids) if issue_ids else None)
        snapshot = _snapshot(entries) if apply else None
        applied = _apply(entries, repairs) if apply else []
    finally:
        _release(entries)

    report = {
        "ok": True,
        "mode": "repair" if apply else "inspect",
        "issues": relevant,
        "issue_count": len(relevant),
        "types": sorted({issue["type"] for issue in relevant}),
        "repairs": repairs,
        "applied": applied,
        "manual": [repair for repair in repairs if repair["type"] == "manual"],
    }

    if not apply:
        report["validation"] = {"passed": None, "note": "inspection only"}
        return report

    after_entries = _collect(object_names)
    try:
        after = _detect(after_entries)
    finally:
        _release(after_entries)
    validation = _validate(relevant, after, snapshot, applied, object_names)
    if not validation["passed"] and snapshot is not None:
        _restore(snapshot)
        report["applied"] = []
        report["rolled_back"] = True
    report["validation"] = validation
    return report
