import ExposurePreview from './ExposurePreview';
import { defaultBasler } from './RecorderTypes';

const first = { ...defaultBasler, autoExposure: false, exposureUs: 200 };
const final = { ...first, exposureUs: 500, gain: 6 };

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

test('coalesces drag events and sends the final pair without a save', async () => {
  const send = jest.fn(async () => {});
  const preview = new ExposurePreview(send, jest.fn());
  preview.update(first);
  preview.update(final);
  await jest.advanceTimersByTimeAsync(50);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(final);
});

test('Save waits for the pending camera call and supersedes queued edits', async () => {
  let done = () => {};
  const send = jest
    .fn(async () => {})
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          done = resolve;
        }),
    );
  const preview = new ExposurePreview(send, jest.fn());
  preview.update(first);
  jest.advanceTimersByTime(50);
  preview.update({ ...first, gain: 3 });
  const save = preview.confirm(final);
  expect(send).toHaveBeenCalledTimes(1);
  done();
  await save;
  await jest.advanceTimersByTimeAsync(100);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith(final);
});

test('cancel drops queued writes and a rejected confirmation fails Save', async () => {
  const send = jest.fn(async () => {
    throw Error('camera busy');
  });
  const preview = new ExposurePreview(send, jest.fn());
  preview.update(first);
  preview.cancel();
  await jest.advanceTimersByTimeAsync(100);
  expect(send).not.toHaveBeenCalled();
  await expect(preview.confirm(final)).rejects.toThrow('camera busy');
});
