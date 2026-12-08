# Motion and interaction

Pi Desktop moves very little. Motion exists to explain a change of state (something opened,
arrived, or went away) and is always short, one-shot, and cheap. Follow these rules when adding a
panel, dialog, popover, or list so it feels like the rest of the app.

## Tokens

Defined on `:root` at the top of `src/styles.css`. Use them instead of literal values.

| Token                    | Value                           | Use for                                                  |
| ------------------------ | ------------------------------- | -------------------------------------------------------- |
| `--motion-instant`       | `80ms`                          | Hover and pressed colour changes, menu exit              |
| `--motion-fast`          | `120ms`                         | Small controls, popovers, autocomplete, every exit       |
| `--motion-base`          | `160ms`                         | Content entering: rows, dialogs, disclosed sections      |
| `--motion-panel`         | `220ms`                         | Large surfaces moving: the sidebar and anything its size |
| `--motion-ease`          | `cubic-bezier(0.2, 0, 0, 1)`    | Everything that enters or moves                          |
| `--motion-ease-exit`     | `cubic-bezier(0.4, 0, 1, 1)`    | Everything that leaves                                   |
| `--motion-shift`         | `4px`                           | The only travel distance for enter and exit              |
| `--motion-delay-loading` | `140ms`                         | Delay before a spinner or skeleton becomes visible       |
| `--column-width`         | `800px`                         | The centred transcript and composer column               |

Nothing is slower than `--motion-panel`. If a transition seems to need more time, it is moving too
far or too much.

## Shared keyframes

All in `src/styles.css`. Reuse them; do not add a near-duplicate.

| Keyframes     | Effect                                   | Typical use                                   |
| ------------- | ---------------------------------------- | --------------------------------------------- |
| `fade-in`     | opacity 0 → 1                            | Overlays, regions, delayed loading UI         |
| `fade-out`    | opacity 1 → 0                            | Overlay and menu exit                         |
| `reveal-down` | fade + rise into place from 4px above    | Content that opens below its trigger          |
| `reveal-up`   | fade + settle into place from 4px below  | Content that opens above its trigger, toasts  |
| `dialog-in`   | fade + 4px rise                          | Centred dialogs                               |
| `dialog-out`  | fade + 2px drop                          | Centred dialogs closing                       |
| `row-enter`   | fade + 4px rise                          | A row appended to the live transcript         |
| `settle`      | opacity 0.6 → 1                          | Streamed text becoming rendered Markdown      |
| `jump-in`     | fade + 4px rise, keeping it centred      | The jump-to-latest control                    |

A typical new panel needs two lines:

```css
.my-panel {
  animation: reveal-down var(--motion-base) var(--motion-ease);
}
.my-panel[data-state="closed"] {
  animation: fade-out var(--motion-fast) var(--motion-ease-exit) forwards;
}
```

## Rules

1. **Animate `transform` and `opacity` only.** Never animate `width`, `height`, `margin`, `top`,
   `left`, or `padding`. If a surface has to leave the layout, change the layout once and slide it
   with a transform. The sidebar does this: a negative margin takes it out of the flow in a single
   layout pass, `translateX` slides it, and `glideWorkspace` in `src/lib/motion.ts` plays one
   compositor slide on the workspace so the column does not jump.
2. **Never write `transition: all`.** List the properties. Hover and focus changes transition
   `color`, `background-color`, and `border-color` only, at `--motion-instant` or `--motion-fast`.
3. **Nothing animates while tokens stream.** Streaming text is plain pre-wrapped text. Do not
   animate tokens, the growing row, or the scroll position. Scroll corrections while pinned are
   instant writes. The jump-to-latest control only smooth-scrolls a short distance over a quiet
   transcript.
4. **Nothing loops while idle.** The only continuous animation is `spin`, on a spinner that is
   visible because work is in progress. No shimmer on skeletons, no pulsing dots on inactive rows.
5. **Entrances are one-shot and only for new things.** A row animates when it is appended to the
   live transcript. A hydrated session, a prepended history page, and rows the virtualizer remounts
   during scrolling do not animate. Apply the same test to any list: animate what just arrived,
   not what was scrolled back into view.
6. **Exits are shorter than entrances** and use `--motion-ease-exit`.
7. **Delay loading UI.** Spinners, skeletons, and "loading" labels fade in after
   `--motion-delay-loading` with `animation-fill-mode: both`, so fast operations never flash one.
   Prefer a skeleton with the shape of the content over a blank region.
8. **Loading UI must not move content.** Float it over the surface (see `.history-loading`) rather
   than inserting it into the flow above content the user is reading.
9. **Prefer CSS to JavaScript.** Use keyframes and `data-state` selectors. Do not add `m.*`
   components for enter and exit; the app currently renders none. Do not add timers to wait for
   an animation. `LazyMotion` and `MotionConfig` stay mounted for gesture or layout work that CSS
   cannot express.

## Dialogs, menus, and popovers

Radix marks closing content with `data-state="closed"` and waits for its animation before
unmounting, so an exit is a CSS rule on that selector.

Dialogs that are mounted conditionally (lazy-loaded, or subscribed to the store only while open)
must be wrapped in `ExitPresence` from `src/components/ui/exit-presence.tsx` and receive the real
`open` value, otherwise they unmount before the exit plays:

```tsx
<ExitPresence open={open}>
  <Suspense fallback={null}>
    <MyDialog open={open} onOpenChange={setOpen} />
  </Suspense>
</ExitPresence>
```

`ExitPresence` unmounts the subtree when the `data-state="closed"` animation ends, so a closed
dialog costs nothing.

## Hover, press, and focus

- Hover changes colour, background, or border. It never moves or resizes the element.
- Every enabled control shows `cursor: pointer`, from one base rule in `src/styles.css`. Disabled
  controls show `not-allowed`. The window controls keep the arrow, as native title-bar buttons do.
  Use a real `<button>` or `<a href>` and the cursor comes for free.
- Pressed is one step past hover: a darker background or lower opacity on text buttons, and a
  `0.94` scale on icon and compact buttons. Text buttons do not scale.
- Do not dim a control at rest with `opacity` to make it quieter. Icons and control edges need 3:1
  against their background, and a muted icon at reduced opacity falls under it.
- Focus rings come from one global rule: `outline: 1px solid var(--ring)` with a `1px` offset on
  `:focus-visible`, and a `-1px` offset for rows that sit flush inside a list or a clipped
  container. New controls get this automatically. Add a full-width row to the inset list in
  `src/styles.css` rather than writing a new outline. Never remove the outline without replacing
  it.
- Text inputs, and wrappers around a borderless input or select, show focus by changing their
  border to `var(--ring)`. `--ring` is at least 3:1 on every surface in both themes; `--faint` and
  `--border` are not, so they cannot carry focus.
- Focus must not look the same as hover. A `:hover, :focus-visible` rule that ends in
  `outline: none` hides the ring from keyboard users.

## Reduced motion

The `prefers-reduced-motion` block at the end of `src/styles.css` handles every CSS animation and
transition. Two details matter:

- Animations keep a `0.01ms` duration so `animationend` still fires. Radix and `ExitPresence`
  depend on it to unmount.
- Transitions are exactly `0s`. A non-zero duration, combined with the default
  `transition-property: all`, turns every scripted style write into a one-frame transition and
  makes measured layout (the transcript height, row offsets) lag behind.

Scripted motion must check `prefersReducedMotion()` from `src/lib/motion.ts` and skip. Use the Web
Animations API (`element.animate`) for a one-shot effect; do not set inline transitions or drive
frames from React state.

## Transcript scrolling

`src/components/conversation.tsx` owns this; other surfaces should not reimplement it.

- The transcript stays pinned to its tail until the user scrolls up, and re-pins within 32px of
  the bottom. Content growing underneath never releases the pin.
- TanStack Virtual anchors by row id (`anchorTo: "end"`, `getItemKey`), so prepending an older
  page keeps the reading position without a manual scroll correction.
- `overflow-anchor` is off on the scroller; the virtualizer is the only thing that corrects scroll.

## Checklist for a new surface

- [ ] Uses the tokens and shared keyframes; no literal durations or easings.
- [ ] Enter and exit animate only `transform` and `opacity`.
- [ ] Has an exit, and is wrapped in `ExitPresence` if conditionally mounted.
- [ ] Loading state is delayed and does not shift content.
- [ ] Nothing animates during streaming or while idle.
- [ ] Looks correct with reduced motion, in both themes, and in a narrow window.
- [ ] Keyboard focus is visible on every control.
