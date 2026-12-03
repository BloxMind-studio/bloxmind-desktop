/**
 * Geometry audit core shared by BloxMind's 3D fixer skill.
 *
 * Kept as plain data so the detection, repair and validation rules can be tested without Blender
 * or Roblox. The skill's Blender (bpy) and Studio (Luau) scripts implement the same rules against
 * their native scene graphs; this module is the reference implementation and the source of the
 * severity and repair vocabulary they use.
 */

export interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface Face {
  readonly id: string;
  /** World-space vertices, in order. Three or more. */
  readonly vertices: readonly Vec3[];
  /** An explicit normal to check against the geometric one, when the source exposes it. */
  readonly normal?: Vec3;
  readonly material?: string;
  readonly transparency?: number;
  /** A deliberate overlay: overlapping it is by design, but it may need a tiny layer offset. */
  readonly layer?: number;
}

export interface GeometryObject {
  readonly id: string;
  readonly kind: "mesh" | "part" | "meshpart";
  readonly position: Vec3;
  readonly size: Vec3;
  readonly rotation?: Vec3;
  readonly faces: readonly Face[];
  readonly material?: string;
  readonly transparency?: number;
  /** User-authored structures (walls, floors, layered decorations) are never auto-removed. */
  readonly intentional?: boolean;
  readonly collides?: boolean;
}

export interface Scene {
  readonly objects: readonly GeometryObject[];
}

export type IssueType =
  | "z_fighting"
  | "duplicate_face"
  | "duplicate_object"
  | "intersection"
  | "coplanar"
  | "normal"
  | "transparency"
  | "floating";

export type Severity = "critical" | "warning" | "info";

export interface Issue {
  readonly type: IssueType;
  readonly severity: Severity;
  /** Object ids and face ids involved, so a repair never guesses which geometry it is touching. */
  readonly objects: readonly string[];
  readonly faces: readonly string[];
  readonly detail: string;
  /** Only set when a minimal offset is provably safe (a layered overlay over a base surface). */
  readonly safeLayerOffset?: {
    readonly above: string;
    readonly below: string;
    readonly distance: number;
  };
}

export type RepairType =
  | "remove_duplicate_face"
  | "merge_duplicate_object"
  | "recalculate_normal"
  | "offset_layer"
  | "manual";

export interface Repair {
  readonly type: RepairType;
  readonly objectID: string;
  /** Set for face-level repairs. */
  readonly faceID?: string;
  /** Set when a second object is involved (merge keeps the first). */
  readonly removeObjectID?: string;
  /** Set for offset_layer. */
  readonly distance?: number;
  readonly note?: string;
}

export interface Validation {
  readonly passed: boolean;
  readonly remaining: readonly Issue[];
  readonly introduced: readonly Issue[];
  readonly preservedIntentional: boolean;
  readonly preservedMaterials: boolean;
}

const EPS = 1e-4;

const almost = (a: number, b: number, epsilon = EPS) => Math.abs(a - b) <= epsilon;

const add = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
const sub = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const scale = (a: Vec3, factor: number): Vec3 => ({
  x: a.x * factor,
  y: a.y * factor,
  z: a.z * factor,
});
const dot = (a: Vec3, b: Vec3) => a.x * b.x + a.y * b.y + a.z * b.z;
const cross = (a: Vec3, b: Vec3): Vec3 => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
});
const length = (a: Vec3) => Math.sqrt(dot(a, a));
const normalize = (a: Vec3): Vec3 => {
  const size = length(a);
  return size < EPS ? { x: 0, y: 0, z: 0 } : scale(a, 1 / size);
};

interface Plane {
  readonly normal: Vec3;
  readonly distance: number;
}

function geometricNormal(face: Face): Vec3 | null {
  const [a, b, c] = face.vertices;
  if (!a || !b || !c) return null;
  const normal = normalize(cross(sub(b, a), sub(c, a)));
  return length(normal) < 0.5 ? null : normal;
}

function planeOf(face: Face): Plane | null {
  const [a] = face.vertices;
  const normal = geometricNormal(face);
  if (!a || !normal) return null;
  // Faces can be wound either way; canonicalize so flipped copies still compare equal.
  const canonical =
    normal.x < 0 || (almost(normal.x, 0) && normal.y < 0) ? scale(normal, -1) : normal;
  return { normal: canonical, distance: dot(canonical, a) };
}

interface Bounds {
  readonly min: Vec3;
  readonly max: Vec3;
}

function boundsOf(points: readonly Vec3[]): Bounds {
  const values = (axis: keyof Vec3) => points.map((point) => point[axis]);
  return {
    min: { x: Math.min(...values("x")), y: Math.min(...values("y")), z: Math.min(...values("z")) },
    max: { x: Math.max(...values("x")), y: Math.max(...values("y")), z: Math.max(...values("z")) },
  };
}

/**
 * Overlap with real area/volume, not just touching at an edge or corner. A shared zero-thickness
 * axis (two coplanar faces) counts as overlapping when both planes sit at the same position.
 */
function overlaps(a: Bounds, b: Bounds, epsilon = EPS): boolean {
  return (["x", "y", "z"] as const).every((axis) => {
    const aFlat = a.max[axis] - a.min[axis] <= epsilon;
    const bFlat = b.max[axis] - b.min[axis] <= epsilon;
    if (aFlat || bFlat) return almost(a.min[axis], b.min[axis], epsilon);
    return Math.min(a.max[axis], b.max[axis]) - Math.max(a.min[axis], b.min[axis]) > epsilon;
  });
}

function samePlane(a: Plane | null, b: Plane | null): boolean {
  return (
    !!a && !!b && almost(dot(a.normal, b.normal), 1, 1e-3) && almost(a.distance, b.distance, 1e-3)
  );
}

function sameVertices(a: Face, b: Face): boolean {
  if (a.vertices.length !== b.vertices.length) return false;
  const key = (v: Vec3) =>
    `${Math.round(v.x / EPS)}:${Math.round(v.y / EPS)}:${Math.round(v.z / EPS)}`;
  const left = a.vertices.map(key).sort().join("|");
  const right = b.vertices.map(key).sort().join("|");
  return left === right;
}

function sameObject(a: GeometryObject, b: GeometryObject): boolean {
  const vec = (v: Vec3) =>
    `${almost(v.x, 0, 1e-6) ? 0 : v.x},${almost(v.y, 0, 1e-6) ? 0 : v.y},${almost(v.z, 0, 1e-6) ? 0 : v.z}`;
  return (
    a.kind === b.kind &&
    vec(a.position) === vec(b.position) &&
    vec(a.size) === vec(b.size) &&
    vec(a.rotation ?? { x: 0, y: 0, z: 0 }) === vec(b.rotation ?? { x: 0, y: 0, z: 0 }) &&
    a.material === b.material &&
    a.transparency === b.transparency &&
    JSON.stringify(a.faces.map((face) => [face.material, face.layer, face.transparency])) ===
      JSON.stringify(b.faces.map((face) => [face.material, face.layer, face.transparency]))
  );
}

const severityOf = (type: IssueType): Severity => {
  if (type === "z_fighting" || type === "normal") return "critical";
  if (
    type === "transparency" ||
    type === "intersection" ||
    type === "duplicate_face" ||
    type === "duplicate_object"
  )
    return "warning";
  return "info";
};

/** Finds issues without changing the scene. Only newly touched objects need to be passed in. */
export function detectGeometryIssues(scene: Scene): Issue[] {
  const issues: Issue[] = [];
  const objects = scene.objects;
  const faces = objects.flatMap((object) =>
    object.faces.map((face) => ({
      object,
      face,
      plane: planeOf(face),
      bounds: boundsOf(face.vertices),
    })),
  );

  for (let i = 0; i < faces.length; i += 1) {
    for (let j = i + 1; j < faces.length; j += 1) {
      const left = faces[i];
      const right = faces[j];
      if (!samePlane(left.plane, right.plane) || !overlaps(left.bounds, right.bounds)) continue;
      const pair = [left.object.id, right.object.id];
      const pairFaces = [left.face.id, right.face.id];

      if (sameVertices(left.face, right.face)) {
        issues.push({
          type: "duplicate_face",
          severity: severityOf("duplicate_face"),
          objects: [...new Set(pair)],
          faces: pairFaces,
          detail: `Faces ${left.face.id} and ${right.face.id} occupy exactly the same space.`,
        });
        continue;
      }

      const transparent = (left.face.transparency ?? 0) > 0 || (right.face.transparency ?? 0) > 0;
      if (transparent) {
        issues.push({
          type: "transparency",
          severity: severityOf("transparency"),
          objects: [...new Set(pair)],
          faces: pairFaces,
          detail: `Transparent surfaces ${left.face.id} and ${right.face.id} overlap; render order is unreliable.`,
        });
        continue;
      }

      const leftLayer = left.face.layer ?? 0;
      const rightLayer = right.face.layer ?? 0;
      if (leftLayer !== rightLayer) {
        const above = leftLayer > rightLayer ? left : right;
        const below = leftLayer > rightLayer ? right : left;
        issues.push({
          type: "z_fighting",
          severity: severityOf("z_fighting"),
          objects: [...new Set(pair)],
          faces: pairFaces,
          detail: `Layered surfaces ${left.face.id} and ${right.face.id} are coplanar.`,
          safeLayerOffset: { above: above.face.id, below: below.face.id, distance: 0.001 },
        });
        continue;
      }

      if (!left.object.intentional && !right.object.intentional) {
        issues.push({
          type: "z_fighting",
          severity: severityOf("z_fighting"),
          objects: [...new Set(pair)],
          faces: pairFaces,
          detail: `Surfaces ${left.face.id} and ${right.face.id} compete for the same depth.`,
        });
      } else {
        issues.push({
          type: "coplanar",
          severity: severityOf("coplanar"),
          objects: [...new Set(pair)],
          faces: pairFaces,
          detail: `Intentional layered surfaces ${left.face.id} and ${right.face.id} share a plane.`,
        });
      }
    }
  }

  for (let i = 0; i < objects.length; i += 1) {
    for (let j = i + 1; j < objects.length; j += 1) {
      const left = objects[i];
      const right = objects[j];
      if (sameObject(left, right)) {
        issues.push({
          type: "duplicate_object",
          severity: severityOf("duplicate_object"),
          objects: [left.id, right.id],
          faces: [],
          detail: `${left.id} and ${right.id} are exact duplicates.`,
        });
      } else if (
        !left.intentional &&
        !right.intentional &&
        overlaps(
          boundsOf(left.faces.flatMap((face) => face.vertices)),
          boundsOf(right.faces.flatMap((face) => face.vertices)),
        )
      ) {
        issues.push({
          type: "intersection",
          severity: severityOf("intersection"),
          objects: [left.id, right.id],
          faces: [],
          detail: `${left.id} and ${right.id} occupy the same volume.`,
        });
      }
    }
  }

  for (const object of objects) {
    for (const face of object.faces) {
      const geometric = planeOf(face)?.normal;
      if (!geometric || !face.normal) continue;
      if (dot(normalize(geometric), normalize(face.normal)) < -0.9) {
        issues.push({
          type: "normal",
          severity: severityOf("normal"),
          objects: [object.id],
          faces: [face.id],
          detail: `Face ${face.id} has an inverted normal.`,
        });
      }
    }
  }

  const touched = new Set<string>();
  for (const object of objects) {
    for (const face of object.faces) {
      for (const vertex of face.vertices) {
        // Ground-level geometry is never floating, even in an otherwise empty scene.
        if (almost(vertex.y, 0)) touched.add(object.id);
      }
    }
  }
  for (const issue of issues) for (const id of issue.objects) touched.add(id);
  for (const object of objects) {
    if (!object.intentional && object.faces.length > 0 && !touched.has(object.id)) {
      issues.push({
        type: "floating",
        severity: severityOf("floating"),
        objects: [object.id],
        faces: [],
        detail: `${object.id} is disconnected from the ground and from other geometry.`,
      });
    }
  }

  return issues;
}

/**
 * Builds the smallest safe repair plan. Ambiguous cases become manual issues: a plan never moves
 * geometry at random and never deletes a user-authored structure.
 */
export function planRepairs(scene: Scene, issues: readonly Issue[]): Repair[] {
  const repairs: Repair[] = [];
  const seen = new Set<string>();
  const objects = new Map(scene.objects.map((object) => [object.id, object]));

  for (const issue of issues) {
    const key = `${issue.type}:${issue.objects.join(",")}:${issue.faces.join(",")}`;
    if (seen.has(key)) continue;
    seen.add(key);

    if (issue.type === "normal") {
      const faceID = issue.faces[0];
      const objectID = issue.objects[0];
      const face = objects.get(objectID)?.faces.find((candidate) => candidate.id === faceID);
      if (face?.normal && !objects.get(objectID)?.intentional) {
        repairs.push({
          type: "recalculate_normal",
          objectID,
          faceID,
          note: "flip the face winding",
        });
      } else {
        repairs.push({
          type: "manual",
          objectID,
          faceID,
          note: "normal ambiguous; inspect manually",
        });
      }
      continue;
    }

    if (issue.type === "duplicate_face") {
      const objectID = issue.objects[0];
      const faceID = issue.faces[1] ?? issue.faces[0];
      const object = objects.get(objectID);
      if (object && !object.intentional && object.faces.length > 1) {
        repairs.push({
          type: "remove_duplicate_face",
          objectID,
          faceID,
          note: "drop one coincident face",
        });
      } else {
        repairs.push({
          type: "manual",
          objectID,
          faceID,
          note: "duplicate face may be intentional",
        });
      }
      continue;
    }

    if (issue.type === "duplicate_object") {
      const [keep, remove] = issue.objects;
      if (!objects.get(remove)?.intentional) {
        repairs.push({ type: "merge_duplicate_object", objectID: keep, removeObjectID: remove });
      } else {
        repairs.push({ type: "manual", objectID: remove, note: "duplicate is marked intentional" });
      }
      continue;
    }

    if (issue.type === "z_fighting" && issue.safeLayerOffset) {
      repairs.push({
        type: "offset_layer",
        objectID: issue.objects[0],
        faceID: issue.safeLayerOffset.above,
        distance: issue.safeLayerOffset.distance,
        note: "minimal layer separation, base surface untouched",
      });
      continue;
    }

    repairs.push({
      type: "manual",
      objectID: issue.objects[0] ?? "",
      faceID: issue.faces[0],
      note: `${issue.type} needs a human decision; geometry left untouched`,
    });
  }

  return repairs;
}

/** Applies only planned, allowlisted changes. Kept objects keep their dimensions and materials. */
export function applyRepairs(scene: Scene, repairs: readonly Repair[]): Scene {
  const removedObjects = new Set(repairs.map((repair) => repair.removeObjectID).filter(Boolean));
  const offsetFaces = new Map(
    repairs
      .filter((repair) => repair.type === "offset_layer" && repair.faceID && repair.distance)
      .map((repair) => [repair.faceID as string, repair.distance as number]),
  );
  const removedFaces = new Set(
    repairs
      .filter((repair) => repair.type === "remove_duplicate_face")
      .map((repair) => repair.faceID),
  );
  const flippedFaces = new Set(
    repairs.filter((repair) => repair.type === "recalculate_normal").map((repair) => repair.faceID),
  );

  return {
    objects: scene.objects
      .filter((object) => !removedObjects.has(object.id))
      .map((object) => ({
        ...object,
        faces: object.faces
          .filter((face) => !removedFaces.has(face.id))
          .map((face) => {
            const distance = offsetFaces.get(face.id);
            const vertices = distance
              ? face.vertices.map((vertex) => {
                  const normal = geometricNormal(face) ?? { x: 0, y: 0, z: 1 };
                  return add(vertex, scale(normal, distance));
                })
              : face.vertices;
            const normal = flippedFaces.has(face.id) ? planeOf(face)?.normal : face.normal;
            return { ...face, vertices, normal: normal ?? face.normal };
          }),
      })),
  };
}

/** Reinspects the result and proves the fix did not trade one artifact for another. */
export function validateRepairs(before: Scene, after: Scene, issues: readonly Issue[]): Validation {
  const remaining = detectGeometryIssues(after);
  const beforeKeys = new Set(
    issues.map((issue) => `${issue.type}:${issue.faces.join(",")}:${issue.objects.join(",")}`),
  );
  const introduced = remaining.filter(
    (issue) => !beforeKeys.has(`${issue.type}:${issue.faces.join(",")}:${issue.objects.join(",")}`),
  );
  const beforeById = new Map(before.objects.map((object) => [object.id, object]));
  const preservedIntentional = before.objects
    .filter((object) => object.intentional)
    .every((object) => {
      const afterObject = after.objects.find((candidate) => candidate.id === object.id);
      return (
        afterObject &&
        JSON.stringify(afterObject.position) === JSON.stringify(object.position) &&
        JSON.stringify(afterObject.size) === JSON.stringify(object.size) &&
        afterObject.faces.length === object.faces.length
      );
    });
  const preservedMaterials = after.objects.every((object) => {
    const original = beforeById.get(object.id);
    return (
      !original ||
      (original.material === object.material &&
        object.faces.every(
          (face) =>
            original.faces.find((candidate) => candidate.id === face.id)?.material ===
            face.material,
        ))
    );
  });
  return {
    passed:
      introduced.length === 0 &&
      preservedIntentional &&
      preservedMaterials &&
      remaining.filter((issue) => issue.severity === "critical").length <=
        issues.filter((issue) => issue.severity === "critical").length,
    remaining,
    introduced,
    preservedIntentional,
    preservedMaterials,
  };
}

/** One-call workflow for agents that only need the final answer. */
export function auditAndRepair(scene: Scene) {
  const issues = detectGeometryIssues(scene);
  const repairs = planRepairs(scene, issues);
  const after = applyRepairs(scene, repairs);
  return { issues, repairs, scene: after, validation: validateRepairs(scene, after, issues) };
}
