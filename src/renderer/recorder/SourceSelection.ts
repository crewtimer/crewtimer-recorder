import type { RecordingProps, SourceType } from './RecorderTypes';

// Existing NDI and SRT installs had AIDA controls. Keep their protocol.
export function sourceOf(props: RecordingProps): SourceType {
  return props.sourceType ?? (props.protocol === 'BASLER' ? 'BASLER' : 'AIDA');
}

export function switchSource(
  props: RecordingProps,
  port: number,
  next: SourceType,
) {
  const current = sourceOf(props);
  const saved = props.sourceSettings?.[next];
  const sourceSettings = {
    ...props.sourceSettings,
    [current]: {
      camera: props.networkCamera,
      protocol: props.protocol,
      viscaPort: port,
      rotation: props.rotation,
    },
  };
  const protocol = next === 'AIDA' ? (saved?.protocol ?? 'SRT') : next;
  const settings: RecordingProps = {
    ...props,
    sourceSettings,
    sourceType: next,
    protocol,
    rotation: saved?.rotation ?? 0,
    networkCamera: saved?.camera ?? '',
  };
  return { settings, port: saved?.viscaPort ?? 52381 };
}
