import * as THREE from 'three'

export interface BenchmarkPath {
  /**
   * Writes the camera position and look-at target for t in [0, 1). The path is a closed loop, flown
   * slower the closer the camera is to the model.
   */
  sample(t: number, position: THREE.Vector3, target: THREE.Vector3): void
}

const PACE_SAMPLES = 1024
/** Speed inside the model's bounds, as a fraction of the speed far from it. */
const INSIDE_SPEED = 0.15
/** Full speed is reached this far from the bounds, in fractions of the model's longest side. */
const FAR_FRACTION = 0.35
/** Half width of the easing window, in samples (about 3% of the lap on each side), and how often it is applied. */
const EASE_RADIUS = 32
const EASE_PASSES = 2
/** How far ahead on the path the camera looks, as a fraction of the lap's length. */
const LOOK_AHEAD = 0.03
/** Distance from the model's side on the side pass, and height above its top on the overflight, in fractions of the longest side. */
const SIDE_CLEARANCE = 0.1
const OVERFLIGHT_CLEARANCE = 0.2

/**
 * The flight, in fractions of the model's bounds so it fits any model of this kind. Rather than
 * circling the model, it goes through it, which is what loads an occlusion test: most of what lies
 * in the frustum is then hidden behind something nearer. Each waypoint is `at(along, up, across)`:
 * 0..1 spans the bounds along the longest horizontal side, the height and the other horizontal
 * side, and values outside 0..1 are outside the model. `lift` and `out` push a point further up or
 * sideways by a fraction of the longest side, for the legs that must clear the model whatever its
 * proportions. Edit the waypoints to change what gets measured.
 *
 *  1. in over the bow and down the whole length through the upper levels, weaving between modules;
 *  2. out past the stern, a descending turn, and back down the length through the lower levels;
 *  3. out through one side, a climbing turn, and straight across the model to the other side;
 *  4. along that side to the stern, from outside, looking at the model;
 *  5. a climbing turn behind the stern and a flight over the whole length, looking down;
 *  6. a descending turn ahead of the bow, back to the start.
 *
 * The camera looks where it is going, except at the waypoints that name a `look` point (legs 4 and 5).
 */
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
  /** Beside the model, level with its lower half. */
  const beside = (along: number) => at(along, 0.4, 1, 0, SIDE_CLEARANCE)
  /** Above the model's centreline. */
  const above = (along: number) => at(along, 1, 0.5, OVERFLIGHT_CLEARANCE)

  const shots: { position: THREE.Vector3; look?: THREE.Vector3 }[] = [
    // 1. Bow to stern, upper levels.
    { position: at(-0.35, 0.75, 0.5) },
    { position: at(0.05, 0.62, 0.45) },
    { position: at(0.3, 0.55, 0.62) },
    { position: at(0.55, 0.5, 0.38) },
    { position: at(0.8, 0.55, 0.58) },
    // 2. Turn behind the stern, then stern to bow, lower levels.
    { position: at(1.12, 0.42, 0.75) },
    { position: at(1.15, 0.22, 0.4) },
    { position: at(0.85, 0.2, 0.42) },
    { position: at(0.55, 0.15, 0.58) },
    { position: at(0.3, 0.25, 0.45) },
    // 3. Out through one side, around, and across the model.
    { position: at(0.08, 0.32, -0.35) },
    { position: at(0.2, 0.75, -0.6) },
    { position: at(0.3, 0.45, 0.5) },
    // 4. Along the other side to the stern, looking at the model a little ahead.
    { position: beside(0.4), look: at(0.5, 0.4, 0.5) },
    { position: beside(0.7), look: at(0.8, 0.4, 0.5) },
    { position: beside(0.95), look: at(0.95, 0.45, 0.5) },
    // 5. Up behind the stern, then over the whole length looking down and a little ahead.
    { position: at(1.2, 1, 0.8, OVERFLIGHT_CLEARANCE * 0.6) },
    { position: above(1), look: at(0.85, 0.4, 0.5) },
    { position: above(0.5), look: at(0.38, 0.4, 0.5) },
    { position: above(0.05), look: at(-0.05, 0.4, 0.5) },
    // 6. Down ahead of the bow, turning back towards it.
    { position: at(-0.45, 1.1, 0.15) },
  ]
  const count = shots.length

  const positions = new THREE.CatmullRomCurve3(
    shots.map((s) => s.position),
    true,
    'centripetal',
  )
  // Where there is no look point the weight below is 0, so the stand-in is only blended through.
  const looks = new THREE.CatmullRomCurve3(
    shots.map((s) => s.look ?? s.position),
    true,
    'centripetal',
  )

  positions.arcLengthDivisions = PACE_SAMPLES
  positions.updateArcLengths()

  // Pacing. At constant speed the close passes rush by (everything is near, so the parallax is large)
  // while the far legs crawl. The camera instead slows down as it nears the model and is slowest
  // inside its bounds, like a pilot would. `cost[i]` is the time spent per unit of length at arc
  // fraction i / PACE_SAMPLES; the run still lasts exactly the chosen duration, so the far legs pay
  // for the slow ones.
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

  const look = new THREE.Vector3()

  return {
    sample(t, position, target) {
      // By default the camera looks where it is going: at the point of the path a little further
      // along. Being a fixed length ahead, the view turns at the pace the camera moves.
      const arc = arcFraction(t - Math.floor(t))
      const k = positions.getUtoTmapping(arc, 0)
      positions.getPoint(k, position)
      positions.getPointAt((arc + LOOK_AHEAD) % 1, target)

      // Near a waypoint with a look point the view eases over to it and back.
      const index = Math.floor(k * count) % count
      const from = shots[index].look ? 1 : 0
      const to = shots[(index + 1) % count].look ? 1 : 0
      if (from + to === 0) return
      const weight = from + (to - from) * THREE.MathUtils.smoothstep(k * count - index, 0, 1)
      target.lerp(looks.getPoint(k, look), weight)
    },
  }
}
