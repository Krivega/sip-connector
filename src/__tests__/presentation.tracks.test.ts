import { createMediaStreamMock } from 'webrtc-mock';

import { dataForConnectionWithAuthorization } from '../__fixtures__';
import flushPromises from '../__fixtures__/flushPromises';
import { doMockSipConnector } from '../doMock';
import { findSenderByTrack } from '../utils/peerConnection';

import type { SipConnector } from '../SipConnector';

const createTrack = (deviceId: string) => {
  return createMediaStreamMock({
    video: { deviceId: { exact: deviceId } },
  }).getVideoTracks()[0] as MediaStreamVideoTrack;
};

describe('Презентация и камера в одном звонке', () => {
  let connector: SipConnector;
  let connection: RTCPeerConnection;
  let screen: MediaStreamVideoTrack;
  let next: MediaStreamVideoTrack;

  beforeEach(async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    connector = doMockSipConnector();
    screen = createTrack('screen');
    next = createTrack('next');

    const connecting = connector.connect(dataForConnectionWithAuthorization);

    await jest.advanceTimersByTimeAsync(1000);
    await connecting;

    const calling = connector.call({
      number: '111',
      mediaStream: createMediaStreamMock({ audio: true }),
    });

    await jest.advanceTimersByTimeAsync(1000);
    connection = await calling;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('включение камеры во время показа сохраняет оба канала', async () => {
    await connector.startPresentation(screen);

    const sender = findSenderByTrack(connection, screen);
    const camera = createTrack('camera');

    await connector.replaceMediaStream(new MediaStream([camera]), { deleteExisting: false });

    expect(sender?.track).toBe(screen);
    expect(findSenderByTrack(connection, camera)).toBeDefined();
    await connector.stopPresentation();
    expect(camera.readyState).toBe('live');
  });

  it('после остановки экрана заменяет действующую камеру, даже если её sender второй', async () => {
    await connector.startPresentation(screen);

    const camera = createTrack('camera');

    await connector.replaceMediaStream(new MediaStream([camera]), { deleteExisting: false });

    const cameraSender = findSenderByTrack(connection, camera);

    await connector.stopPresentation();
    await connector.replaceMediaStream(new MediaStream([next]), { deleteExisting: false });

    expect(cameraSender?.track).toBe(next);
    expect(findSenderByTrack(connection, camera)).toBeUndefined();
  });

  it('при addMissing=false камера не вытесняет показ', async () => {
    await connector.startPresentation(screen);

    const camera = createTrack('camera');

    await connector.replaceMediaStream(new MediaStream([camera]), {
      deleteExisting: false,
      addMissing: false,
    });

    expect(findSenderByTrack(connection, screen)).toBeDefined();
    expect(findSenderByTrack(connection, camera)).toBeUndefined();
  });

  it('повторный показ не занимает канал, уже отданный камере', async () => {
    await connector.startPresentation(screen);
    await connector.stopPresentation();

    const camera = createTrack('camera');

    await connector.replaceMediaStream(new MediaStream([camera]), { deleteExisting: false });
    await connector.startPresentation(next);
    expect(findSenderByTrack(connection, camera)).toBeDefined();
    await connector.stopPresentation();
    expect(camera.readyState).toBe('live');
    expect(next.readyState).toBe('ended');
  });

  it('ended активного захвата завершает показ и один раз уведомляет сервер', async () => {
    await connector.startPresentation(screen);

    const sendInfo = jest.spyOn(connector.apiManager, 'sendStoppedPresentation');
    const ended = jest.fn();

    connector.on('presentation:ended', ended);
    screen.dispatchEvent(new Event('ended'));
    await flushPromises();

    expect(connector.presentationManager.stateMachine.isIdle).toBe(true);
    expect(ended).toHaveBeenCalledWith(screen);
    await connector.stopPresentation();
    expect(sendInfo).toHaveBeenCalledTimes(1);
  });

  it('после смены экрана освобождает старый трек и слушает только новый', async () => {
    await connector.startPresentation(screen);
    await connector.updatePresentation(next);

    expect(screen.readyState).toBe('ended');
    screen.dispatchEvent(new Event('ended'));
    await flushPromises();
    expect(connector.presentationManager.stateMachine.activeVideoTrack).toBe(next);
    expect(next.readyState).toBe('live');
    next.dispatchEvent(new Event('ended'));
    await flushPromises();
    expect(connector.presentationManager.stateMachine.isIdle).toBe(true);
  });

  it('не останавливает тот же трек при обновлении параметров', async () => {
    await connector.startPresentation(screen);
    await connector.updatePresentation(screen);
    expect(screen.readyState).toBe('live');
  });

  it('сохраняет старый трек и его обработчик при отказе сервера', async () => {
    await connector.startPresentation(screen);
    jest
      .spyOn(connector.apiManager, 'askPermissionToStartPresentation')
      .mockRejectedValueOnce(new Error('denied'));
    await expect(connector.updatePresentation(next)).rejects.toThrow('denied');
    expect(screen.readyState).toBe('live');
    expect(connector.presentationManager.stateMachine.activeVideoTrack).toBe(screen);
    screen.dispatchEvent(new Event('ended'));
    await flushPromises();
    expect(connector.presentationManager.stateMachine.isIdle).toBe(true);
  });

  it('завершение прежнего захвата во время INFO не останавливает согласованную замену', async () => {
    await connector.startPresentation(screen);

    let confirm!: () => void;

    jest.spyOn(connector.apiManager, 'askPermissionToStartPresentation').mockReturnValueOnce(
      new Promise<void>((resolve) => {
        confirm = resolve;
      }),
    );

    const updating = connector.updatePresentation(next);

    await flushPromises();
    screen.dispatchEvent(new Event('ended'));
    confirm();
    await updating;
    await flushPromises();

    expect(connector.presentationManager.stateMachine.activeVideoTrack).toBe(next);
    expect(next.readyState).toBe('live');
  });

  it('ended сразу после вызова updatePresentation не прерывает новый показ', async () => {
    await connector.startPresentation(screen);

    const updating = connector.updatePresentation(next);

    screen.dispatchEvent(new Event('ended'));
    await updating;
    await flushPromises();

    expect(connector.presentationManager.stateMachine.activeVideoTrack).toBe(next);
    expect(next.readyState).toBe('live');
  });

  it('переключение экрана в обработчике ended сохраняет новый показ', async () => {
    await connector.startPresentation(screen);

    screen.dispatchEvent(new Event('ended'));
    await connector.updatePresentation(next);
    await flushPromises();

    expect(connector.presentationManager.stateMachine.activeVideoTrack).toBe(next);
    expect(next.readyState).toBe('live');
  });

  it('отмена между попытками запуска освобождает ожидающую замену и не включает захват', async () => {
    jest
      .spyOn(connector.apiManager, 'askPermissionToStartPresentation')
      .mockRejectedValueOnce(new Error('retry'));

    const starting = connector.startPresentation(screen, { callLimit: 2 });

    await flushPromises();

    const updating = connector.updatePresentation(next);
    const stopping = connector.stopPresentation();
    const results = Promise.allSettled([starting, updating, stopping]);

    await flushPromises();

    expect(connector.presentationManager.isPendingPresentation).toBe(false);
    await expect(results).resolves.toMatchObject([
      { status: 'rejected' },
      { status: 'rejected', reason: new Error('Presentation is no longer active') },
      { status: 'fulfilled' },
    ]);
    expect(findSenderByTrack(connection, next)).toBeUndefined();
  });

  it('учитывает завершение захвата до подтверждения запуска', async () => {
    await connector.startPresentation(screen, {
      onAddedTransceiver: async () => {
        screen.stop();
      },
    });
    await flushPromises();
    expect(connector.presentationManager.stateMachine.isIdle).toBe(true);
  });

  it('ошибка INFO об остановке из браузера доступна через событие failed', async () => {
    await connector.startPresentation(screen);

    const failed = jest.fn();
    const error = new Error('stop failed');

    connector.on('presentation:failed', failed);
    jest.spyOn(connector.apiManager, 'sendStoppedPresentation').mockRejectedValueOnce(error);
    screen.dispatchEvent(new Event('ended'));
    await flushPromises();
    expect(failed).toHaveBeenCalledWith(error);
  });

  it('сохраняет degradationPreference при настройке битрейта и смене экрана', async () => {
    await connector.startPresentation(screen, { degradationPreference: 'maintain-resolution' });

    const sender = findSenderByTrack(connection, screen);

    expect(sender?.getParameters().degradationPreference).toBe('maintain-resolution');
    await connector.updatePresentation(next, { degradationPreference: 'maintain-framerate' });
    await jest.advanceTimersByTimeAsync(1000);
    expect(sender?.getParameters().degradationPreference).toBe('maintain-framerate');
    expect(sender?.getParameters().encodings[0].maxBitrate).toBe(1_000_000);
  });
});
