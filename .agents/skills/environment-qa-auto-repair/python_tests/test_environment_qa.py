import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import environment_qa as qa  # noqa: E402


def building(name="hospital", min=(10, 0, 10), max=(20, 8, 20)):
    return {"name": name, "kind": "building", "min": list(min), "max": list(max), "material": "brick", "front_normal": [0, 0, 1]}


def scene(objects, ground_y=0.0):
    return qa.Scene(objects=objects, ground_y=ground_y)


class Geometry(unittest.TestCase):
    def test_building_intersecting_road_is_detected_and_repaired(self):
        objects = [
            building(min=(10, 0, 10), max=(20, 8, 20)),
            {"name": "main_street", "kind": "road", "min": [0, -0.1, 18], "max": [30, 0.5, 22], "material": "asphalt"},
        ]
        issues = qa.audit(scene(objects))
        self.assertTrue(any(i.kind == "building_intersection" for i in issues))
        before = issues[0].severity
        _, log, final = qa.run_repair_loop(scene(objects))
        self.assertTrue(log)
        self.assertFalse(any(i.kind == "building_intersection" for i in final))
        self.assertEqual(before, "critical")

    def test_door_embedded_in_wall_is_detected_and_moved_exterior(self):
        objects = [
            building(min=(0, 0, 0), max=(10, 8, 10)),
            {"name": "front_door", "kind": "door", "min": [4, 0, 4], "max": [5, 3, 6], "material": "wood", "front_normal": [0, 0, 1], "view_direction": [0, 0, 1]},
        ]
        issues = qa.audit(scene(objects))
        self.assertTrue(any(i.kind in {"buried_entrance", "blocked_entrance", "entrance_access"} for i in issues))
        _, log, final = qa.run_repair_loop(scene(objects))
        self.assertTrue(any(entry["type"] == "move_door_exterior" for entry in log))
        self.assertFalse(any(i.kind in {"buried_entrance", "blocked_entrance"} for i in final))

    def test_two_nearly_coplanar_surfaces_with_different_materials(self):
        objects = [
            {"name": "road", "kind": "road", "min": [0, 0, 0], "max": [10, 0.001, 10], "material": "asphalt"},
            {"name": "decal", "kind": "furniture", "min": [0, 0, 0], "max": [10, 0.001, 10], "material": "paint"},
        ]
        issues = qa.audit(scene(objects))
        # Distinct kinds touching at a shared plane with different materials.
        self.assertTrue(any(i.kind in {"z_fighting", "overlapping_surface"} for i in issues))

    def test_floating_street_object_is_detected_and_dropped(self):
        objects = [
            {"name": "road", "kind": "road", "min": [0, -0.1, 0], "max": [10, 0, 10], "material": "asphalt"},
            {"name": "lamp", "kind": "street_furniture", "min": [5, 2, 5], "max": [5.3, 4, 5.3], "material": "metal"},
        ]
        issues = qa.audit(scene(objects))
        self.assertTrue(any(i.kind == "floating" for i in issues))
        _, log, final = qa.run_repair_loop(scene(objects))
        self.assertTrue(any(entry["type"] == "drop_to_ground" for entry in log))
        self.assertFalse(any(i.kind == "floating" for i in final))

    def test_buried_object_is_detected(self):
        objects = [{"name": "bench", "kind": "street_furniture", "min": [0, -2, 0], "max": [1, -1, 1], "material": "wood"}]
        self.assertTrue(any(i.kind == "buried" for i in qa.audit(scene(objects))))


class Signage(unittest.TestCase):
    def test_reversed_hospital_sign_is_detected_and_flipped(self):
        objects = [
            building("hospital", (0, 0, 0), (10, 8, 10)),
            {"name": "hospital_sign", "kind": "sign", "min": [3, 4, 10.01], "max": [7, 6, 10.02], "material": "metal", "front_normal": [0, 0, -1], "view_direction": [0, 0, 1], "text": "HOSPITAL"},
        ]
        issues = qa.audit(scene(objects))
        self.assertTrue(any(i.kind == "reversed_signage" for i in issues))
        _, log, final = qa.run_repair_loop(scene(objects))
        self.assertTrue(any(entry["type"] == "flip_normal" for entry in log))
        self.assertFalse(any(i.kind == "reversed_signage" for i in final))

    def test_incorrectly_oriented_exterior_signage(self):
        objects = [
            building("shop", (0, 0, 0), (10, 8, 10)),
            {"name": "shop_sign", "kind": "sign", "min": [3, 4, 10.01], "max": [7, 6, 10.02], "material": "metal", "front_normal": [1, 0, 0], "view_direction": [0, 0, 1]},
        ]
        self.assertTrue(any(i.kind in {"orientation", "reversed_signage"} for i in qa.audit(scene(objects))))

    def test_sign_with_no_viewing_direction_is_flagged(self):
        objects = [
            building("shop", (0, 0, 0), (10, 8, 10)),
            {"name": "sign", "kind": "sign", "min": [3, 4, 10.01], "max": [7, 6, 10.02], "material": "metal", "front_normal": [0, 0, 1], "view_direction": [0, 0, 0]},
        ]
        self.assertTrue(any(i.kind == "orientation" for i in qa.audit(scene(objects))))


class RepairLoop(unittest.TestCase):
    def test_repairs_are_verified_and_logged(self):
        objects = [
            building(min=(10, 0, 10), max=(20, 8, 20)),
            {"name": "road", "kind": "road", "min": [0, -0.1, 18], "max": [30, 0.5, 22], "material": "asphalt"},
        ]
        repaired, log, final = qa.run_repair_loop(scene(objects))
        self.assertTrue(log)
        self.assertFalse(any(i.severity in {"critical", "high"} for i in final))
        self.assertEqual(qa.report(repaired)["critical"], 0)

    def test_intentional_geometry_is_not_blindly_moved(self):
        # Two intentionally overlapping walls (connected assembly) must not be auto-separated.
        objects = [
            {"name": "wall_a", "kind": "wall", "min": [0, 0, 0], "max": [10, 3, 0.2], "material": "brick", "intentional": True},
            {"name": "wall_b", "kind": "wall", "min": [0, 0, 0], "max": [10, 3, 0.2], "material": "brick", "intentional": True},
        ]
        qa.run_repair_loop(scene(objects))
        self.assertEqual(objects[0]["min"], [0, 0, 0])


if __name__ == "__main__":
    unittest.main()
