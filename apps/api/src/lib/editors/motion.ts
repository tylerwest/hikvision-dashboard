import { asRecord, child, booleanValue, numberValue, textValue } from '../../isapi/xml.js';
import { ensureRecord } from './shared.js';
import type { EditorDescriptor, MotionDraft, MotionEditorDocument } from './types.js';

export const motionEditor: EditorDescriptor<MotionEditorDocument, MotionDraft> = {
  path: (channel) => `/ISAPI/ContentMgmt/InputProxy/channels/${channel}/video/motionDetection`,

  read(document, channel, hash) {
    const root = asRecord(asRecord(document).MotionDetection);
    const grid = asRecord(child(root, 'Grid'));
    const layout = asRecord(child(root, 'MotionDetectionLayout'));
    const layoutBody = asRecord(child(layout, 'layout'));
    return {
      kind: 'motion',
      channel,
      hash,
      enabled: booleanValue(child(root, 'enabled')) ?? false,
      sensitivityLevel: numberValue(child(layout, 'sensitivityLevel')) ?? 4,
      rows: numberValue(child(grid, 'rowGranularity')) ?? 18,
      columns: numberValue(child(grid, 'columnGranularity')) ?? 22,
      gridMap: (textValue(child(layoutBody, 'gridMap')) ?? '').toLowerCase(),
    };
  },

  apply(document, draft) {
    const root = ensureRecord(document, 'MotionDetection');
    root.enabled = String(draft.enabled);
    const layout = ensureRecord(root, 'MotionDetectionLayout');
    layout.sensitivityLevel = String(draft.sensitivityLevel);
    const layoutBody = ensureRecord(layout, 'layout');
    layoutBody.gridMap = draft.gridMap;
    return document;
  },
};
