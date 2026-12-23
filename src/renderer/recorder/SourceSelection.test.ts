import { DefaultRecordingProps } from './RecorderTypes';
import { sourceOf, switchSource } from './SourceSelection';

test('existing network cameras retain the AIDA protocol and port after a round trip', () => {
  ['NDI', 'SRT'].forEach((protocol) => {
    const old = { ...DefaultRecordingProps, protocol, networkCamera: 'AIDA X' };
    expect(sourceOf(old)).toBe('AIDA');
    const basler = switchSource(old, 5678, 'BASLER');
    expect(basler.settings).toMatchObject({
      protocol: 'BASLER',
      networkCamera: '',
    });
    const ndi = switchSource(
      { ...basler.settings, networkCamera: 'Basler 123', rotation: -90 },
      5678,
      'NDI',
    );
    expect(ndi.settings).toMatchObject({ protocol: 'NDI', networkCamera: '' });
    const aida = switchSource(
      { ...ndi.settings, networkCamera: 'NDI Y' },
      0,
      'AIDA',
    );
    expect(aida).toMatchObject({
      port: 5678,
      settings: { protocol, networkCamera: 'AIDA X' },
    });
    const restored = switchSource(aida.settings, aida.port, 'BASLER');
    expect(restored.settings).toMatchObject({
      networkCamera: 'Basler 123',
      rotation: -90,
    });
    expect(switchSource(restored.settings, 5678, 'NDI')).toMatchObject({
      port: 0,
      settings: { networkCamera: 'NDI Y', protocol: 'NDI' },
    });
  });
});
test('legacy Basler settings survive a switch to AIDA', () => {
  const old = {
    ...DefaultRecordingProps,
    protocol: 'BASLER',
    networkCamera: 'Basler 456',
  };
  expect(sourceOf(old)).toBe('BASLER');
  const aida = switchSource(old, 52381, 'AIDA');
  expect(aida.settings.protocol).toBe('SRT');
  expect(
    switchSource(aida.settings, aida.port, 'BASLER').settings.networkCamera,
  ).toBe(old.networkCamera);
});
