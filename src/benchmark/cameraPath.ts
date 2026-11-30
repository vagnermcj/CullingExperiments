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

/**
 * The flight, in fractions of the model's bounds so it fits any model of this kind: a wide overview,
 * a bow approach, close passes along the deck, a run between the modules, a top-down pass and the
 * far side. Edit the waypoints to change what gets measured.
 */
export const createBenchmarkPath = (bounds: THREE.Box3): BenchmarkPath => {
  const size = bounds.getSize(new THREE.Vector3())
  const c = bounds.getCenter(new THREE.Vector3())
  const longest = Math.max(size.x, size.y, size.z)
  const { min, max } = bounds
  const at = (fx: number, y: number, z: number) => new THREE.Vector3(min.x + fx * size.x, y, z)

  const shots: [THREE.Vector3, THREE.Vector3][] = [
    [new THREE.Vector3(c.x, c.y + size.y * 0.5 + longest * 0.15, max.z + longest * 0.6), c.clone()],
    [at(0.1, c.y + longest * 0.08, max.z + longest * 0.35), at(0.3, c.y, c.z)],
    [at(0.25, c.y + size.y * 0.25, max.z + longest * 0.12), at(0.45, c.y + size.y * 0.1, c.z)],
    [
      at(0.45, c.y + size.y * 0.35, c.z + size.z * 0.1),
      at(0.65, c.y + size.y * 0.2, c.z - size.z * 0.1),
    ],
    [at(0.6, max.y + longest * 0.25, c.z + size.z * 0.05), at(0.68, c.y, c.z)],
    [at(0.95, c.y + size.y * 0.3, max.z + longest * 0.2), at(0.7, c.y + size.y * 0.1, c.z)],
    [
      at(0.75, c.y + size.y * 0.2, min.z - longest * 0.15),
      new THREE.Vector3(c.x, c.y + size.y * 0.1, c.z),
    ],
    [at(0.3, c.y + size.y * 0.4, min.z - longest * 0.2), at(0.5, c.y + size.y * 0.1, c.z)],
  ]

  const positions = new THREE.CatmullRomCurve3(
    shots.map(([p]) => p),
    true,
    'centripetal',
  )
  const targets = new THREE.CatmullRomCurve3(
    shots.map(([, t]) => t),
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

  return {
    sample(t, position, target) {
      // Both curves are read at the same curve parameter, so the look-at target stays in step with the
      // camera (each waypoint is reached with its own target) instead of drifting along its own length.
      const k = positions.getUtoTmapping(arcFraction(t - Math.floor(t)), 0)
      positions.getPoint(k, position)
      targets.getPoint(k, target)
    },
  }
}
