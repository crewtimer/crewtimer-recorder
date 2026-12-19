import uuidgen from 'short-uuid';
import { showErrorDialog } from '../components/ErrorDialog';
import type {
  ViscaMessage,
  ViscaMessageProps,
  ViscaResponse,
} from './ViscaTypes';

const handlers = new Map<string, (reply: ViscaResponse) => void>();

export function handleViscaResult(reply: ViscaResponse) {
  if (!reply.id) return;
  const resolve = handlers.get(reply.id);
  handlers.delete(reply.id);
  resolve?.(reply);
}

export async function sendViscaCommandToDevice({
  ip,
  port,
  data,
}: ViscaMessageProps): Promise<ViscaResponse> {
  if (port === 0) return { status: 'OK' };
  return new Promise<ViscaResponse>((resolve, reject) => {
    const id = uuidgen.generate();
    handlers.set(id, resolve);
    window.msgbus
      .sendMessage<ViscaMessage, ViscaResponse>('recorder', {
        op: 'send-visca-cmd',
        props: { id, ip, port, data },
      })
      .catch((reason) => {
        handlers.delete(id);
        showErrorDialog(reason);
        reject(reason);
      });
  });
}
