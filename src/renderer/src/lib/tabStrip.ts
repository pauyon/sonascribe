import type { KeyboardEvent } from 'react'

/**
 * Arrow-key navigation for a `role="tablist"`, attached to the strip itself.
 *
 * Tabs are one stop in the tab order, not one per tab: you reach the strip
 * with Tab and move inside it with the arrows. That means the strip needs a
 * roving tabindex (`tabIndexFor` below) as well as this handler, and the two
 * have to agree about which tab is current.
 *
 * Selection follows focus, which is the right pattern here because both
 * panels are already mounted — moving between them costs nothing, so there
 * is no reason to make the user press Enter as well.
 *
 * `tabs` must be in the same order the buttons are rendered: the handler
 * focuses the nth `[role="tab"]` inside the strip.
 */
export function tabStripKeyDown<T extends string>(
  tabs: readonly T[],
  active: T,
  select: (tab: T) => void
): (event: KeyboardEvent<HTMLElement>) => void {
  return (event) => {
    const current = tabs.indexOf(active)
    if (current < 0 || tabs.length < 2) return

    let next: number
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        next = (current + 1) % tabs.length
        break
      case 'ArrowLeft':
      case 'ArrowUp':
        next = (current - 1 + tabs.length) % tabs.length
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = tabs.length - 1
        break
      default:
        return
    }

    // Arrow keys would otherwise scroll the page out from under the strip.
    event.preventDefault()
    select(tabs[next])
    const buttons = event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')
    buttons[next]?.focus()
  }
}

/** The roving tabindex value for one tab in a strip. */
export function tabIndexFor(isActive: boolean): 0 | -1 {
  return isActive ? 0 : -1
}
