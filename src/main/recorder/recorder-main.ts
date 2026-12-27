import {
  shutdownRecorder,
  nativeVideoRecorder,
} from 'crewtimer_video_recorder';
import { timeRepairActive } from '../util/windows-time-handler';
import { msgbus } from '../msgbus/msgbus-util';
import {
  RecorderMessage,
  RecorderResponse,
} from '../../renderer/recorder/RecorderTypes';

export function initRecorder() {
  msgbus.addSubscriber<RecorderMessage, RecorderResponse>(
    'recorder',
    async (_dest: string, message: RecorderMessage) => {
      if (message.op === 'start-recording' && timeRepairActive())
        throw Error('Wait for Windows Time setup to finish before recording.');
      const ret = nativeVideoRecorder(message);
      return ret;
    },
  );
}

export function stopRecorder() {
  try {
    console.log('Calling shutdown recorder');
    shutdownRecorder();
    console.log('Post shutdown recorder');
    return { status: 'OK' };
  } catch (err) {
    const message = `${err instanceof Error ? err.message : err}`;
    console.error(message);
    return { status: message };
  }
}
