import { describe, expect, it } from 'vitest';
import { parseXml, serializeXml } from '../src/isapi/xml.js';

describe('xml helpers', () => {
  it('keeps numeric-looking values as strings and preserves attributes', () => {
    const parsed = parseXml<{
      DeviceInfo: {
        '@_version': string;
        '@_xmlns': string;
        model: string;
        deviceType: string;
      };
    }>(
      `<?xml version="1.0" encoding="UTF-8" ?>
       <DeviceInfo version="1.0" xmlns="http://www.hikvision.com/ver20/XMLSchema">
         <model>TEST-NVR-MODEL</model>
         <deviceType>IPC</deviceType>
       </DeviceInfo>`,
    );

    expect(parsed.DeviceInfo.model).toBe('TEST-NVR-MODEL');
    expect(parsed.DeviceInfo['@_version']).toBe('1.0');
  });

  it('round-trips a parsed document', () => {
    const xml = `<StreamingChannel id="101"><id>101</id><enabled>true</enabled></StreamingChannel>`;
    const first = parseXml(xml);
    const second = parseXml(serializeXml(first));
    expect(second).toEqual(first);
  });

  it('removes namespace prefixes from tags', () => {
    const parsed = parseXml<{ ResponseStatus: { statusCode: string } }>(
      `<psia:ResponseStatus xmlns:psia="urn:psialliance-org">
         <psia:statusCode>6</psia:statusCode>
       </psia:ResponseStatus>`,
    );
    expect(parsed.ResponseStatus.statusCode).toBe('6');
  });
});
