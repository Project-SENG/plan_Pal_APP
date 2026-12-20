import { AdSlot } from '../ads/AdSlot';

/**
 * DC-062 ADS-01: the end of the Templates gallery, where the one ad slot lives (last child of the page).
 * No template content is built yet, so the gallery has no cards: the count is 0 and the slot renders nothing.
 * When templates ship, pass the number of cards on screen and the slot appears after them.
 */
export const TEMPLATE_CARDS: readonly unknown[] = [];

export function TemplatesGalleryEnd() {
  return <AdSlot placement="templates_gallery_end" contentCount={TEMPLATE_CARDS.length} />;
}
