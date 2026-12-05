/** An inline owner input retains its own message actions inside the reply row. */
export function messageActionTarget(target: Element) {
  const element = target.closest<HTMLElement>("[data-steer-message-id], article[data-message-id]");
  const id = element?.dataset.steerMessageId ?? element?.dataset.messageId;
  return element && id ? { element, id } : undefined;
}
