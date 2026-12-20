import { AdSlot } from '../ads/AdSlot';
import { EmptyState, Page } from '../../components/ui';

/**
 * DC-062 ADS-01: the Templates gallery with the one ad slot as its last child.
 * No template content is built yet, so the gallery has no cards: the count is 0 and the slot renders nothing.
 * When templates ship, render their cards above the slot and pass their number.
 */
export const TEMPLATE_CARDS: readonly unknown[] = [];

export function TemplatesScreen() {
  return (
    <Page testID="templates-screen">
      <EmptyState title="No templates found" next="Templates are not available yet." note={null} />
      <AdSlot placement="templates_gallery_end" contentCount={TEMPLATE_CARDS.length} />
    </Page>
  );
}
