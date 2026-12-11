# R3F & Spatial UI Performance Guide

Authoritative performance rules for PetPlay's scene layer, adapted from React Three Fiber's
[Scaling performance](https://r3f.docs.pmnd.rs/advanced/scaling-performance) and
[Performance pitfalls](https://r3f.docs.pmnd.rs/advanced/pitfalls) guides for PetPlay's stack
(R3F v10 + `@pmndrs/scheduler` + `@pmndrs/uikit` + `@preact/signals-core` + `math` + `raythree`).

## 1. Never mount/unmount heavy subtrees on toggles — flip visibility instead

Mounting and unmounting 3D meshes, `GrabBox`es, and `@pmndrs/uikit` trees triggers geometry/material
construction, Yoga layout rebuilds, MSDF text layout (`getKerning`), and GC pauses (typically
30–60 ms stalls in VR).

- **Pattern:** Lazy-mount once on first open (`const [mounted, setMounted] = useState(open)`), then
  keep mounted and toggle **both** `visible={open}` and `intersectChildren={open}` (pointer events
  ignore `visible`, so `intersectChildren` is required to stop rays from hitting hidden UI):
  ```tsx
  <group visible={open} {...({ intersectChildren: open } as Record<string, unknown>)}>
  ```
- **Examples in codebase:** `SettingsWindowOverlay`, `SpatialContextToolbar`, `SnapSlotMarkers`,
  `FacingVisibility`.

## 2. Never call `setState` in `useFrame` or high-frequency pointer loops

Routing per-frame updates through React reconciles subtrees every tick and causes visible judder.

- **For 3D transforms / meshes:** mutate Three.js objects directly via `useRef` inside `useFrame`,
  always scaling by `delta` (clamped to `<= 0.05 s`) so motion is refresh-rate independent.
- **For `@pmndrs/uikit` animations (opacity, scale, colors, slides):** drive `@preact/signals-core`
  signals via [classes/environment/ui/motion.ts](../../classes/environment/ui/motion.ts)
  (`useSpringSignal`, `useSpringColor`, `SPRING_*`). `uikit` consumes signals natively with zero
  React re-renders, and `SpringDriver` unregisters its single shared `@pmndrs/scheduler` job when
  all springs are at rest (zero idle cost).

## 3. Use `@pmndrs/scheduler` options instead of full-rate polling

R3F v10's `useFrame` passes options directly to `@pmndrs/scheduler`
([classes/r3fWebgpuCompat.ts](../../classes/r3fWebgpuCompat.ts)):

- Cap low-frequency work with `{ fps: 4, enabled: hasWork }` (e.g. toast expiry ticks, polling).
- Order dependent jobs explicitly with `phase` (`"update"`, `"render"`, `"finish"`) or
  `before`/`after` rather than relying on component mount order.
- Disable idle jobs with `enabled: false` instead of early-returning at 90–120 Hz.

## 4. Reuse geometries, materials, and scratch vectors/matrices

- Never allocate `new THREE.Vector3()`, `new THREE.Matrix4()`, `new THREE.Quaternion()`, or
  `new THREE.MeshBasicMaterial()` inside `useFrame` or per-render hot paths.
- Share static materials/geometries at module scope (e.g. `SLOT_ENABLED_MATERIAL` in
  `snapSlotMarkers.tsx`) or via `useMemo`.
- Prefer `math/time` (`spring.update`, `spring.damp`) and `math/color` (`color.lerp`) over
  allocating temporary objects or strings on every tick.

## 5. `@pmndrs/uikit` rules (performance, pitfalls & types)

Distilled from uikit's official guides (vendored under
`submodules/threewebxrwebgpudeno/submodules/uikit/docs/advanced/`):

- **Bypass React for frequent updates:** animate with `@preact/signals-core` signals (zero property
  diffing, zero React re-renders — see `motion.ts`) or `ref.current.setProperties({ ... })` (and
  `resetProperties({})` to restore initial props).
- **Avoid Yoga layout thrashing:** changing flex/layout props (`width`, `height`, `padding`,
  `borderWidth`) forces Yoga to re-layout the whole panel. For hover/press/focus animations, use
  non-layout properties (`transformScaleX/Y`, `transformTranslateX/Y/Z`, `opacity`,
  `backgroundColor`, `borderColor`). Avoid `overflow: "hidden"` in this renderer (see `primitives.tsx`).
- **Minimize custom `MaterialClass`es and font families:** each distinct material class or font
  family adds a separate draw call / batch split. Stick to PetPlay's two MSDF atlases (`roboto`,
  `material-icons`).
- **Async children inside `<Content>`:** `<Content>` measures bounds at creation. Always wrap
  `<Suspense>` *outside* `<Content>` (never inside), or lockstep font-loading with measurement
  as [classes/environment/ui/text.tsx](../../classes/environment/ui/text.tsx) does.
- **Non-transparent objects inside `<Content>`:** uikit uses a custom transparent sorter; embedded
  objects must either be transparent or write to the depth buffer with a slight `+Z` offset.
- **Pointer event types (`Object3DEventMap`):** `@pmndrs/pointer-events` must augment Three's
  `Object3DEventMap` before uikit is imported — PetPlay enforces this via
  [types/pointer-events-first.d.ts](../../types/pointer-events-first.d.ts) in `tsconfig.json`.

## 6. Measuring & catching regressions

- **Microbenchmarks (`@pmndrs/labs`):**
  ```sh
  deno task bench --no-save                   # quick run
  deno task bench --compare                   # compare against saved baseline
  deno task bench inspect --object-layouts    # V8 tiers, deopts, polymorphism, GC
  ```
- **Interactive frame-drop & judder playtests:**
  ```sh
  deno task playtest judder --profile --hz=90 # single-window, settings, keyboard, toasts
  deno task playtest stress --profile --hz=90 # 3-display hierarchy, edit mode, resize, multiplayer
  ```
