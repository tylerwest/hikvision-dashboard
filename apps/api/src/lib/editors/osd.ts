import {
  asArray,
  asRecord,
  child,
  booleanValue,
  numberValue,
  textValue,
  type XmlRecord,
} from '../../isapi/xml.js';
import { ensureRecord, readScale } from './shared.js';
import type { EditorDescriptor, OsdDraft, OsdEditorDocument } from './types.js';

export const osdEditor: EditorDescriptor<OsdEditorDocument, OsdDraft> = {
  path: (channel) => `/ISAPI/ContentMgmt/InputProxy/channels/${channel}/video/overlays`,

  read(document, channel, hash) {
    const root = asRecord(asRecord(document).VideoOverlay);
    const list = asRecord(child(root, 'TextOverlayList'));
    const dateTime = asRecord(child(root, 'DateTimeOverlay'));
    const channelName = asRecord(child(root, 'channelNameOverlay'));
    return {
      kind: 'osd',
      channel,
      hash,
      scale: readScale(root),
      textOverlays: asArray<XmlRecord>(list.TextOverlay).map((item) => ({
        id: numberValue(child(item, 'id')) ?? 0,
        enabled: booleanValue(child(item, 'enabled')) ?? false,
        positionX: numberValue(child(item, 'positionX')) ?? 0,
        positionY: numberValue(child(item, 'positionY')) ?? 0,
        text: textValue(child(item, 'displayText')) ?? '',
      })),
      dateTime: {
        enabled: booleanValue(child(dateTime, 'enabled')) ?? false,
        x: numberValue(child(dateTime, 'positionX')) ?? 0,
        y: numberValue(child(dateTime, 'positionY')) ?? 0,
      },
      channelName: {
        enabled: booleanValue(child(channelName, 'enabled')) ?? false,
        x: numberValue(child(channelName, 'positionX')) ?? 0,
        y: numberValue(child(channelName, 'positionY')) ?? 0,
      },
    };
  },

  apply(document, draft) {
    const root = ensureRecord(document, 'VideoOverlay');
    const list = ensureRecord(root, 'TextOverlayList');
    const existing = new Map(
      asArray<XmlRecord>(list.TextOverlay).map((item) => [
        numberValue(child(item, 'id')) ?? 0,
        item,
      ]),
    );

    list.TextOverlay = draft.textOverlays.map((item) => {
      const template = existing.get(item.id);
      return {
        ...(template?.['@_version']
          ? { '@_version': template['@_version'] }
          : { '@_version': '1.0' }),
        id: String(item.id),
        enabled: String(item.enabled),
        positionX: item.positionX.toFixed(6),
        positionY: item.positionY.toFixed(6),
        displayText: item.text,
      };
    });

    const dateTime = ensureRecord(root, 'DateTimeOverlay');
    dateTime.enabled = String(draft.dateTime.enabled);
    dateTime.positionX = String(draft.dateTime.x);
    dateTime.positionY = String(systemRowY(draft.dateTime.y));

    const channelName = ensureRecord(root, 'channelNameOverlay');
    channelName.enabled = String(draft.channelName.enabled);
    channelName.positionX = String(draft.channelName.x);
    channelName.positionY = String(systemRowY(draft.channelName.y));
    return document;
  },
};

/**
 * The device stores the date/time and channel-name overlays on 32-pixel text
 * rows, so write the value it will read back instead of a position it silently
 * changes.
 */
function systemRowY(y: number): number {
  return Math.floor(y / 32) * 32;
}
