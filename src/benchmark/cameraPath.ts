import * as THREE from 'three'

export interface BenchmarkPath {
  /** Camera position and target for t in [0, 1) along a closed loop, slower near the model. */
  sample(t: number, position: THREE.Vector3, target: THREE.Vector3): void
}

const PACE_SAMPLES = 1024
/** Speed inside the model's bounds, as a fraction of the speed far from it. */
const INSIDE_SPEED = 0.1
/** Full speed is reached this far from the bounds, in fractions of the model's longest side. */
const FAR_FRACTION = 0.35
/** Half width of the easing window, in samples (about 3% of the lap on each side), and how often it is applied. */
const EASE_RADIUS = 32
const EASE_PASSES = 2
/** How far ahead on the path the camera looks, as a fraction of the lap's length. */
const LOOK_AHEAD = 0.03
/** Height of the top layer above the model's top, in fractions of the longest side. */
const OVERFLIGHT_CLEARANCE = 0.2
/** Heights of the two layers inside the model, and of the point the top layer looks down at, in fractions of the model's height. */
const MIDDLE_HEIGHT = 0.5
const BASE_HEIGHT = 0.15
const LOOK_DOWN_HEIGHT = 0.5
/** Each layer goes out along one lane and comes back along the other, in fractions of the model's width. */
const OUT_LANE = 0.3
const BACK_LANE = 0.7
/** Waypoints of a leg, and of the turn behind the stern, in fractions of the model's length. */
const LEG = [0.05, 0.35, 0.65, 0.95]
const STERN_TURN = 1.15

interface Waypoint {
  position: THREE.Vector3
  /** Look down at the model under the path ahead, instead of straight along the path. */
  lookDown?: boolean
}

// The flight, as waypoints `at(along, up, across)` in fractions of the model bounds (outside 0..1 is
// outside the model). Three layers, each a lap of the model's length: above it (everything in view,
// little occluded), through its middle and through its base (most of the frustum occluded).
export const createBenchmarkPath = (bounds: THREE.Box3): BenchmarkPath => {
  const size = bounds.getSize(new THREE.Vector3())
  const { min } = bounds
  const longest = Math.max(size.x, size.y, size.z)
  // Y is up; the model's length is whichever horizontal side is longer.
  const lengthIsX = size.x >= size.z
  const at = (along: number, up: number, across: number, lift = 0, out = 0) => {
    const sideways = out * longest
    return new THREE.Vector3(
      min.x + (lengthIsX ? along * size.x : across * size.x + sideways),
      min.y + up * size.y + lift * longest,
      min.z + (lengthIsX ? across * size.z + sideways : along * size.z),
    )
  }
  /** One lap of a layer: bow to stern along one lane, around behind the stern, back along the other. */
  const layer = (up: number, lift = 0, lookDown = false): Waypoint[] =>
    [
      ...LEG.map((along) => at(along, up, OUT_LANE, lift)),
      at(STERN_TURN, up, 0.5, lift),
      ...[...LEG].reverse().map((along) => at(along, up, BACK_LANE, lift)),
    ].map((position) => ({ position, lookDown }))

  // Every layer starts and ends at the bow, so the turns ahead of it also change layer.
  const waypoints: Waypoint[] = [
    // 1. Above the model, looking down at it.
    ...layer(1, OVERFLIGHT_CLEARANCE, true),
    // Down ahead of the bow, turning back towards it.
    { position: at(-0.35, 1, 0.5) },
    // 2. Through the middle of the model.
    ...layer(MIDDLE_HEIGHT),
    { position: at(-0.25, (MIDDLE_HEIGHT + BASE_HEIGHT) / 2, 0.5) },
    // 3. Through the base of the model.
    ...layer(BASE_HEIGHT),
    // Out ahead of the bow and up in a wide turn, back to the top layer.
    { position: at(-0.3, 0.6, 0.8) },
    { position: at(-0.55, 1, 0.35, OVERFLIGHT_CLEARANCE * 0.35) },
  ]
  const count = waypoints.length
  const lookDownY = min.y + LOOK_DOWN_HEIGHT * size.y

  const positions = new THREE.CatmullRomCurve3(
    waypoints.map((w) => w.position),
    true,
    'centripetal',
  )

  positions.arcLengthDivisions = PACE_SAMPLES
  positions.updateArcLengths()

  // Pacing: the camera slows down near and inside the model. `cost[i]` is the time per unit length at
  // arc fraction i / PACE_SAMPLES, normalised so the lap keeps its duration.
  const farDistance = longest * FAR_FRACTION
  const point = new THREE.Vector3()
  let cost = new Float64Array(PACE_SAMPLES)
  for (let i = 0; i < PACE_SAMPLES; i++) {
    positions.getPointAt(i / PACE_SAMPLES, point)
    const far = THREE.MathUtils.smoothstep(bounds.distanceToPoint(point), 0, farDistance)
    cost[i] = 1 / (INSIDE_SPEED + (1 - INSIDE_SPEED) * far)
  }
  // Blurred around the loop so the camera eases in and out instead of braking at the bounds.
  for (let pass = 0; pass < EASE_PASSES; pass++) {
    const blurred = new Float64Array(PACE_SAMPLES)
    for (let i = 0; i < PACE_SAMPLES; i++) {
      let total = 0
      for (let k = -EASE_RADIUS; k <= EASE_RADIUS; k++)
        total += cost[(i + k + PACE_SAMPLES) % PACE_SAMPLES]
      blurred[i] = total / (2 * EASE_RADIUS + 1)
    }
    cost = blurred
  }
  // time[i]: fraction of the lap elapsed when the camera reaches arc fraction i / PACE_SAMPLES.
  const time = new Float64Array(PACE_SAMPLES + 1)
  for (let i = 0; i < PACE_SAMPLES; i++) time[i + 1] = time[i] + cost[i]
  const lap = time[PACE_SAMPLES]
  for (let i = 1; i <= PACE_SAMPLES; i++) time[i] /= lap

  const arcFraction = (u: number): number => {
    let low = 0
    let high = PACE_SAMPLES
    while (high - low > 1) {
      const mid = (low + high) >> 1
      if (time[mid] <= u) low = mid
      else high = mid
    }
    return (low + (u - time[low]) / (time[high] - time[low])) / PACE_SAMPLES
  }

  return {
    sample(t, position, target) {
      // By default the camera looks where it is going: at the point of the path a little further
      // along. Being a fixed length ahead, the view turns at the pace the camera moves.
      const arc = arcFraction(t - Math.floor(t))
      const k = positions.getUtoTmapping(arc, 0)
      positions.getPoint(k, position)
      positions.getPointAt((arc + LOOK_AHEAD) % 1, target)

      // On the top layer that point is dropped into the model, so the camera looks down at what is
      // under the path ahead; the view eases over between a waypoint that looks down and one that
      // does not. The target stays ahead of the camera, never straight below it.
      const index = Math.floor(k * count) % count
      const from = waypoints[index].lookDown ? 1 : 0
      const to = waypoints[(index + 1) % count].lookDown ? 1 : 0
      if (from + to === 0) return
      const weight = from + (to - from) * THREE.MathUtils.smoothstep(k * count - index, 0, 1)
      target.y += (lookDownY - target.y) * weight
    },
  }
}
