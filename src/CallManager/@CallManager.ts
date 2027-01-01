import { IncomingResponse, C as JsSIP_C } from '@krivega/jssip';
import { EventEmitterProxy } from 'events-constructor';

import {
  isEnteringAnySpectatorRole,
  isEnteringSpectatorRole,
  isExitingAnySpectatorRole,
  isExitingSpectatorRole,
} from '@/CallSessionState';
import resolveDebug from '@/logger';
import { StaleParticipantManager } from '@/StaleParticipantManager';
import { DeferredCommandRunner } from '@/tools';
import { throwIfAborted } from '@/tools/throwIfAborted';
import { createCanceledError } from '@/utils/errors';
import { createCallStateMachine, ECallStatus } from './CallStateMachine';
import { createEvents } from './events';
import { MCUSession } from './MCUSession';
import { resolveRecvQuality } from './quality';
import RecvSession from './RecvSession';
import { RemoteStreamsManager } from './RemoteStreamsManager';
import { StreamsChangeTracker } from './StreamsChangeTracker';
import { StreamsManagerProvider } from './StreamsManagerProvider';

import type { RTCSession, UA } from '@krivega/jssip';
import type { ApiManager } from '@/ApiManager';
import type { CallSessionState, TCallRole, TCallRoleSpectator } from '@/CallSessionState';
import type { ContentedStreamManager } from '@/ContentedStreamManager';
import type { ICallStateMachine } from './CallStateMachine';
import type { TEventMap } from './events';
import type { TRestartIceOptions } from './MCUSession';
import type { TEffectiveQuality, TRecvQuality } from './quality';
import type {
  TAnswerToIncomingCall,
  TCallManagerStartCall,
  TCallManagerTools,
  TRemoteStreams,
  TRemoteTracksChangeType,
  TReplaceMediaStream,
  TStreamsManagerTools,
} from './types';

const UDP_PROTOCOL = 'udp' as const;
const SPECTATOR_EXIT_GRACE_MS = 300;

const debug = resolveDebug('CallManager');
const getLocalCandidatesFromReceiver = (receiver: RTCRtpReceiver): RTCIceCandidate[] => {
  // eslint-disable-next-line unicorn/prefer-ternary
  if (receiver.transport?.iceTransport) {
    // @ts-expect-error
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call
    return receiver.transport.iceTransport.getLocalCandidates();
  }

  return [];
};

const getLocalCandidatesFromPeerConnection = (
  peerConnection: RTCPeerConnection,
): RTCIceCandidate[] => {
  const receivers = peerConnection.getReceivers();

  return receivers.flatMap(getLocalCandidatesFromReceiver);
};

const getLocalPortsFromPeerConnection = (peerConnection: RTCPeerConnection): number[] => {
  const allLocalCandidates = getLocalCandidatesFromPeerConnection(peerConnection);

  const localCandidatesWithValidPort = allLocalCandidates.filter(({ protocol, port }) => {
    return port !== null && UDP_PROTOCOL === protocol;
  });

  const localPorts = localCandidatesWithValidPort.map(({ port }) => {
    return port;
  }) as number[];

  return [...new Set(localPorts)];
};

const getStreamHint = (event: RTCTrackEvent) => {
  return event.streams[0]?.id;
};

/** Для тестов и использования в deferred runner: возвращает token или выбрасывает при отсутствии inRoomContext. */
export function getInRoomTokenOrThrow(stateMachine: ICallStateMachine): string {
  const { inRoomContext } = stateMachine;

  if (inRoomContext === undefined) {
    throw new Error(
      '[CallManager] Invariant: inRoomContext expected when deferred runner executes (state IN_ROOM)',
    );
  }

  return inRoomContext.token;
}

class CallManager extends EventEmitterProxy<TEventMap> {
  public readonly stateMachine: ICallStateMachine;

  public readonly sessionState: CallSessionState;

  protected isPendingCall = false;

  protected isPendingAnswer = false;

  private readonly mainRemoteStreamsManager = new RemoteStreamsManager();

  private readonly recvRemoteStreamsManager = new RemoteStreamsManager();

  private readonly streamsManagerProvider: StreamsManagerProvider;

  private readonly contentedStreamManager: ContentedStreamManager;

  private readonly tools: TCallManagerTools;

  private readonly staleParticipantManager: StaleParticipantManager;

  private readonly roleManager = {
    hasSpectator: (): boolean => {
      return this.pendingSpectatorExit !== undefined || this.sessionState.hasSpectator();
    },
    reset: (): void => {
      this.sessionState.reset();
    },
  };

  private readonly mcuSession: MCUSession;

  private recvSession?: RecvSession;

  private disposeRecvSessionTrackListener?: () => void;

  private disposeInRoomCredentialsListener?: () => void;

  private pendingSpectatorExit?: { previous: TCallRoleSpectator; next: TCallRole };

  private spectatorExitTimeout?: ReturnType<typeof setTimeout>;

  private readonly deferredStartRecvSessionRunner: DeferredCommandRunner<
    TCallRoleSpectator['recvParams'],
    ECallStatus
  >;

  private readonly streamsChangeTracker = new StreamsChangeTracker();

  // Запуск, который ещё не отправил INVITE.
  private startCallAbortController?: AbortController;

  public constructor(
    { contentedStreamManager }: { contentedStreamManager: ContentedStreamManager },
    tools: TCallManagerTools,
    { callSessionState }: { callSessionState: CallSessionState },
  ) {
    super(createEvents());

    this.contentedStreamManager = contentedStreamManager;
    this.tools = tools;
    this.mcuSession = new MCUSession(this.events, tools.waitForSignaling);
    this.stateMachine = createCallStateMachine(this.events);
    this.sessionState = callSessionState;
    this.sessionState.subscribeRoleChanges(this.onRoleChangeRequested);
    this.streamsManagerProvider = new StreamsManagerProvider(
      this.mainRemoteStreamsManager,
      this.recvRemoteStreamsManager,
    );
    this.deferredStartRecvSessionRunner = new DeferredCommandRunner<
      TCallRoleSpectator['recvParams'],
      ECallStatus
    >({
      subscribe: (listener) => {
        return this.stateMachine.onStateChange(listener);
      },
      isReady: (state) => {
        return state === ECallStatus.IN_ROOM;
      },
      isCancelled: (state) => {
        return state === ECallStatus.IDLE;
      },
      onExecute: (command) => {
        debug('startRecvSessionForced', command);
        this.startRecvSessionForced({ audioChannel: command.audioId }).catch(() => {});
      },
    });

    this.subscribeCallEndedStateMachine();
    this.subscribeCallStatusChange();
    this.subscribeMcuRemoteTrackEvents();
    this.subscribeContentedStreamEvents();
    this.staleParticipantManager = new StaleParticipantManager({
      callManager: this,
      getServerUrl: tools.getSipServerUrl,
    });
  }

  public get requested() {
    return this.isPendingCall || this.isPendingAnswer;
  }

  public get connection(): RTCPeerConnection | undefined {
    return this.mcuSession.connection;
  }

  public get isCallActive(): boolean {
    return this.mcuSession.isCallActive;
  }

  public get number(): string | undefined {
    return this.stateMachine.number;
  }

  public get isCallInitiator(): boolean {
    return this.stateMachine.isCallInitiator;
  }

  public get isDirectP2PRoom(): boolean {
    return this.stateMachine.isDirectP2PRoom;
  }

  public get isPresentationCall(): boolean {
    return this.stateMachine.isPresentationCall;
  }

  public get isDisconnecting(): boolean {
    return this.stateMachine.isDisconnecting;
  }

  public get localPorts(): number[] {
    const peerConnection = this.getActivePeerConnection();

    return peerConnection ? getLocalPortsFromPeerConnection(peerConnection) : [];
  }

  // For testing purposes
  public getStreamsManagerProvider(): StreamsManagerProvider {
    return this.streamsManagerProvider;
  }

  public getContentedStreamManager(): ContentedStreamManager {
    return this.contentedStreamManager;
  }

  public getEstablishedRTCSession = (): RTCSession | undefined => {
    return this.mcuSession.getEstablishedRTCSession();
  };

  public subscribeToApiEvents(apiManager: ApiManager): void {
    this.stateMachine.subscribeToApiEvents(apiManager.events);
    this.sessionState.subscribeToApiEvents(apiManager.events);
  }

  public startCall: TCallManagerStartCall = async (ua, getUri, params) => {
    debug('startCall', params);

    const getUa =
      typeof ua === 'function'
        ? ua
        : () => {
            return ua;
          };

    // Без UA звонок отклоняется до `start-call`, как и раньше.
    getUa();
    this.abortStartCall();

    const abortController = new AbortController();

    this.startCallAbortController = abortController;
    this.isPendingCall = true;

    this.events.emit('start-call', {
      extraHeaders: params.extraHeaders,
      number: params.number,
      answer: false,
    });

    let resolvedUa: UA;

    try {
      await this.staleParticipantManager.disconnectStale(abortController.signal);
      throwIfAborted(abortController.signal);
      // UA берём после шага: за время шага AutoConnector мог его пересоздать.
      resolvedUa = getUa();
    } catch (error) {
      // Прерванный запуск молчит: последствия отмены уже применил тот, кто её вызвал.
      if (!abortController.signal.aborted) {
        this.isPendingCall = false;
        this.emitStartCallFailed(error);
      }

      throw error;
    } finally {
      if (this.startCallAbortController === abortController) {
        this.startCallAbortController = undefined;
      }
    }

    return this.mcuSession.startCall(resolvedUa, getUri, params).finally(() => {
      this.isPendingCall = false;
    });
  };

  public async endCall(): Promise<void> {
    debug('endCall');

    const isStartCallAborted = this.abortStartCall();
    // До `end-call`: звонок из его обработчика должен застать подключение уже устаревшим.
    const onByeConfirmed = this.staleParticipantManager.handleEndCall();

    this.events.emit('end-call');

    // Без `failed` машина звонка осталась бы в DISCONNECTING: сессии JsSIP ещё нет.
    if (isStartCallAborted) {
      this.emitFailedCall(new IncomingResponse(), JsSIP_C.causes.CANCELED);
    }

    return this.mcuSession.endCall(onByeConfirmed);
  }

  public async renegotiate(): Promise<boolean> {
    debug('renegotiate');

    return this.hasSpectator() ? this.renegotiateRecvSession() : this.renegotiateMcuSession();
  }

  // Исходящие потоки (например, презентация) идут только через MCU-сессию, независимо от роли
  public async renegotiateMcuSession(): Promise<boolean> {
    debug('renegotiateMcuSession');

    return this.mcuSession.renegotiate();
  }

  public async renegotiateIfPending(): Promise<boolean> {
    return this.mcuSession.renegotiateIfPending();
  }

  public answerToIncomingCall: TAnswerToIncomingCall = async (
    extractIncomingRTCSession: () => RTCSession,
    params,
  ): Promise<RTCPeerConnection> => {
    debug('answerToIncomingCall', params);

    // Тихо: синтетический `failed` разорвал бы у потребителей уже принимаемый входящий.
    if (this.abortStartCall()) {
      this.stateMachine.reset();
    }

    this.isPendingAnswer = true;

    const rtcSession = extractIncomingRTCSession();

    this.events.emit('start-call', {
      answer: true,
      extraHeaders: params.extraHeaders,
      number: rtcSession.remote_identity.uri.user,
    });

    return this.mcuSession.answerToIncomingCall(rtcSession, params).finally(() => {
      this.isPendingAnswer = false;
    });
  };

  public getMainRemoteStream(): MediaStream | undefined {
    const { mainStream } = this.getRemoteStreams();

    return mainStream;
  }

  public getRemoteStreams() {
    const { getRemoteStreams } = this.getActiveStreamsManagerTools();

    return getRemoteStreams();
  }

  public getToken() {
    return this.stateMachine.token;
  }

  public getRecvQuality():
    { effectiveQuality: TEffectiveQuality; quality: TRecvQuality } | undefined {
    const { recvSession } = this;

    if (recvSession === undefined) {
      return undefined;
    }

    const effectiveQuality = recvSession.getEffectiveQuality();
    const quality = recvSession.getQuality();

    return {
      quality,
      effectiveQuality,
    };
  }

  public readonly getActivePeerConnection = () => {
    return this.hasSpectator() ? this.recvSession?.peerConnection : this.mcuSession.connection;
  };

  public hasSpectator(): boolean {
    return this.roleManager.hasSpectator();
  }

  public async replaceMediaStream(
    mediaStream: Parameters<TReplaceMediaStream>[0],
    options?: Parameters<TReplaceMediaStream>[1],
  ): Promise<void> {
    debug('replaceMediaStream', mediaStream, options);

    return this.mcuSession.replaceMediaStream(mediaStream, {
      ...options,
      isExcludedSender: this.tools.isPresentationSender,
    });
  }

  public async restartIce(options?: TRestartIceOptions): Promise<boolean> {
    debug('restartIce', options);

    return this.mcuSession.restartIce(options);
  }

  public async restartRecvSession(): Promise<boolean> {
    debug('restartRecvSession');

    const { recvSession } = this;

    if (!this.hasSpectator() || !recvSession) {
      return false;
    }

    const audioChannel = recvSession.getAudioChannel();
    const quality = recvSession.getQuality();
    const { callResult } = await this.startRecvSessionForced(
      { audioChannel, quality },
      { silent: true },
    );

    return callResult;
  }

  public async setRecvQuality(quality: TRecvQuality): Promise<boolean> {
    debug('setRecvQuality', quality);

    const { recvSession } = this;

    if (!this.hasSpectator() || !recvSession) {
      return false;
    }

    const previousQuality = recvSession.getQuality();
    const previousEffectiveQuality = recvSession.getEffectiveQuality();
    const audioChannel = recvSession.getAudioChannel();

    const targetEffectiveQuality = resolveRecvQuality(quality);

    // Если качество не изменилось, ничего не делаем
    if (quality === previousQuality && targetEffectiveQuality === previousEffectiveQuality) {
      return false;
    }

    // Не пересоздаем RecvSession если не изменилось effectiveQuality
    // (например, 'auto' -> 'high' не требует пересоздания RecvSession, если effectiveQuality уже 'high')
    if (targetEffectiveQuality === previousEffectiveQuality) {
      await recvSession.setQuality(quality); // для обновления quality. renegotiate не будет вызван

      // Защита от отправки ивентов в UI для старой сессии
      if (!this.isCurrentRecvSession(recvSession)) {
        return false;
      }

      this.events.trigger('recv-quality-changed', {
        previousQuality,
        quality,
        effectiveQuality: previousEffectiveQuality,
      });

      return true;
    }

    try {
      const { session, callResult } = await this.startRecvSessionForced(
        { audioChannel, quality },
        { silent: true },
      );

      if (callResult) {
        // Защита: пока ждали возврата из startRecvSession, сессию могли убить
        if (!this.isCurrentRecvSession(session)) {
          return false;
        }

        const effectiveQuality = session.getEffectiveQuality();

        this.events.trigger('recv-quality-changed', {
          previousQuality,
          quality,
          effectiveQuality,
        });

        return true;
      }

      return false;
    } catch {
      return false; // Подавление ошибки: startRecvSession уже вызвал this.failed()
    }
  }

  public async applyQuality(quality: TRecvQuality): Promise<boolean> {
    debug('applyQuality', quality);

    const { recvSession } = this;

    if (!this.hasSpectator() || !recvSession) {
      return false;
    }

    const previousQuality = recvSession.getQuality();

    const result = await recvSession.applyQuality(quality);

    // Защита: пока ждали ответа, сессия стала неактуальной
    if (!this.isCurrentRecvSession(recvSession)) {
      return false;
    }

    if (result.applied) {
      this.events.trigger('recv-quality-changed', {
        previousQuality,
        quality,
        effectiveQuality: result.effectiveQuality,
      });
    }

    return result.applied;
  }

  public async failed(message: IncomingResponse, cause: string): Promise<void> {
    this.emitFailedCall(message, cause);

    await this.endCall();
  }

  private emitFailedCall(message: IncomingResponse, cause: string) {
    this.events.trigger('failed', { message, cause, originator: 'local' });
  }

  /** `true` — прерван запуск, ещё не отправивший INVITE. */
  private abortStartCall(): boolean {
    const { startCallAbortController } = this;

    if (startCallAbortController === undefined) {
      return false;
    }

    this.startCallAbortController = undefined;
    this.isPendingCall = false;
    startCallAbortController.abort(createCanceledError('CallManager'));

    return true;
  }

  // Без `failed` машина звонка осталась бы в CONNECTING: сессии JsSIP ещё нет.
  private emitStartCallFailed(error: unknown): void {
    const message = new IncomingResponse();

    message.body = error instanceof Error ? error.message : String(error);

    this.emitFailedCall(message, JsSIP_C.causes.INTERNAL_ERROR);
  }

  private readonly reset: () => void = () => {
    debug('reset');
    this.cancelPendingSpectatorExit();
    this.mainRemoteStreamsManager.reset();
    this.recvRemoteStreamsManager.reset();
    this.stopRecvSession();
    this.deferredStartRecvSessionRunner.cancel();
    this.streamsChangeTracker.reset();
    this.mcuSession.reset();
    this.roleManager.reset();
  };

  private subscribeCallEndedStateMachine() {
    this.stateMachine.onStateChange((state) => {
      if (state === ECallStatus.IDLE) {
        debug('onStateChange to IDLE -> reset');
        this.reset();
      }
    });
  }

  private subscribeCallStatusChange() {
    const onStatusChanged = this.createCallStatusChangeListener();

    this.onRace(['accepted', 'confirmed', 'ended', 'failed'], onStatusChanged);
  }

  /** Хранит prev/next и эмитит CALL_STATUS_CHANGED только при реальном изменении. */
  private createCallStatusChangeListener(): () => void {
    let prevIsCallActive = this.isCallActive;

    return () => {
      const nextIsCallActive = this.isCallActive;

      if (nextIsCallActive !== prevIsCallActive) {
        this.events.trigger('call-status-changed', { isCallActive: nextIsCallActive });
      }

      prevIsCallActive = nextIsCallActive;
    };
  }

  private subscribeMcuRemoteTrackEvents() {
    this.on('peerconnection:ontrack', (event: RTCTrackEvent) => {
      this.addRemoteTrack(this.mainRemoteStreamsManager, event.track, getStreamHint(event));
    });
  }

  private addRemoteTrack(
    manager: RemoteStreamsManager,
    track: MediaStreamTrack,
    streamHint?: string,
  ) {
    const result = manager.addTrack(track, {
      streamHint,
      onRemoved: (event) => {
        this.handleChangedRemoteTracks(manager, 'removed', {
          isRemovedStream: event.isRemovedStream,
          isAddedStream: false,
          trackId: event.trackId,
          participantId: event.participantId,
        });
      },
    });

    if (!result.isAddedTrack) {
      return;
    }

    this.handleChangedRemoteTracks(manager, 'added', {
      isRemovedStream: false,
      isAddedStream: result.isAddedStream,
      trackId: track.id,
      participantId: result.participantId,
    });
  }

  private handleChangedRemoteTracks(
    manager: RemoteStreamsManager,
    changeType: TRemoteTracksChangeType,
    {
      trackId,
      participantId,
      isRemovedStream,
      isAddedStream,
    }: { trackId: string; participantId: string; isRemovedStream: boolean; isAddedStream: boolean },
  ) {
    const tools = this.getActiveStreamsManagerTools();

    if (manager !== tools.manager) {
      return;
    }

    const streams = tools.getRemoteStreams();

    this.emitEventChangedRemoteTracks(streams, changeType, { trackId, participantId });

    if (isAddedStream || isRemovedStream) {
      this.emitEventChangedRemoteStreams(streams);
    }
  }

  private emitEventChangedRemoteTracks(
    streams: TRemoteStreams,
    changeType: TRemoteTracksChangeType,
    { trackId, participantId }: { trackId: string; participantId: string },
  ) {
    this.events.trigger('remote-tracks-changed', {
      streams,
      changeType,
      trackId,
      participantId,
    });
  }

  private readonly emitEventChangedRemoteStreamsConnected = (): void => {
    this.emitEventChangedRemoteStreams(this.getRemoteStreams());
  };

  private emitEventChangedRemoteStreams(streams: TRemoteStreams) {
    // Проверяем, изменились ли streams с предыдущего вызова
    if (!this.streamsChangeTracker.hasChanged(streams)) {
      return; // Не эмитим событие, если streams не изменились
    }

    this.streamsChangeTracker.updateLastEmittedStreams(streams);
    this.events.trigger('remote-streams-changed', { streams });
  }

  private getActiveStreamsManagerTools(): TStreamsManagerTools {
    return this.streamsManagerProvider.getActiveStreamsManagerTools({
      isSpectator: this.hasSpectator(),
      stateInfo: this.contentedStreamManager.getStateInfo(),
    });
  }

  private attachRecvSessionTracks(session: RecvSession) {
    const { peerConnection } = session;
    const handleTrack = (event: RTCTrackEvent) => {
      this.addRemoteTrack(this.recvRemoteStreamsManager, event.track, getStreamHint(event));
    };

    peerConnection.addEventListener('track', handleTrack);
    this.disposeRecvSessionTrackListener = () => {
      peerConnection.removeEventListener('track', handleTrack);
    };
  }

  private async startRecvSessionForced(
    params: { audioChannel: string; quality?: TRecvQuality },
    { silent }: { silent?: boolean } = {},
  ) {
    debug('startRecvSessionForced', {
      audioChannel: params.audioChannel,
      quality: params.quality,
      silent,
    });

    return this.startRecvSession(
      { audioChannel: params.audioChannel, quality: params.quality },
      {
        silent,
      },
    );
  }

  private async startRecvSession(
    { audioChannel, quality }: { audioChannel: string; quality?: TRecvQuality },
    { silent }: { silent?: boolean } = {},
  ): Promise<
    { session: RecvSession; callResult: boolean } | { session: undefined; callResult: false }
  > {
    this.disposeInRoomCredentialsListener?.();

    const credentials = this.stateMachine.getInRoomCredentials();

    debug('startRecvSession', { audioChannel, quality, silent, credentials });

    if (credentials === undefined) {
      return { session: undefined, callResult: false };
    }

    this.stopRecvSession({ silent });

    const config = {
      audioChannel,
      quality,
      pcConfig: this.mcuSession.getPcConfig(),
    };

    const session = new RecvSession(config, { sendOffer: this.tools.sendOffer });

    this.recvSession = session;
    this.recvRemoteStreamsManager.reset();
    this.attachRecvSessionTracks(session);

    const callPromise = session.call({
      conferenceNumber: credentials.conferenceForToken,
      token: credentials.token,
    });

    return callPromise
      .then((result) => {
        // Защита: промис зарезолвился, но сессию уже отменили/перезаписали
        if (!this.isCurrentRecvSession(session)) {
          debug('startRecvSession resolved, but session was overridden or stopped');

          return { session: undefined, callResult: false as const };
        }

        if (silent !== true) {
          this.events.emit('recv-session-started');
        }

        if (result) {
          this.disposeInRoomCredentialsListener =
            this.stateMachine.onInRoomConferenceForTokenChange(() => {
              debug('onInRoomConferenceForTokenChange');
              this.renegotiateRecvSession().catch(() => {});
            });
        }

        return { session, callResult: result };
      })
      .catch(async (error: unknown) => {
        const isCurrentRecvSession = this.isCurrentRecvSession(session);

        debug('startRecvSession error', {
          error,
          isCurrentRecvSession,
        });

        if (!isCurrentRecvSession || RecvSession.isCanceledError(error)) {
          debug('startRecvSession cancelled due to role change or explicit stop');

          return { session: undefined, callResult: false as const };
        }

        this.stopRecvSession();

        const message = new IncomingResponse();

        message.body = error instanceof Error ? error.message : String(error);

        const cause = JsSIP_C.causes.INTERNAL_ERROR;

        await this.failed(message, cause);
        throw error;
      });
  }

  private stopRecvSession({ silent }: { silent?: boolean } = {}) {
    const isActive = Boolean(this.recvSession);

    debug('stopRecvSession', { silent, isActiverecvSession: isActive });

    this.disposeInRoomCredentialsListener?.();
    this.disposeInRoomCredentialsListener = undefined;

    this.recvSession?.close();
    this.recvSession = undefined;
    this.disposeRecvSessionTrackListener?.();
    this.disposeRecvSessionTrackListener = undefined;
    this.recvRemoteStreamsManager.reset();

    if (isActive && silent !== true) {
      this.events.emit('recv-session-ended');
    }
  }

  private readonly onRoleChangeRequested = ({
    previous,
    next,
  }: {
    previous: TCallRole;
    next: TCallRole;
  }) => {
    debug('onRoleChangeRequested', { previous, next });

    if (isEnteringSpectatorRole(previous, next)) {
      const pendingExit = this.pendingSpectatorExit;
      const canReuseRecvSession =
        pendingExit?.previous.recvParams.audioId === next.recvParams.audioId;

      this.cancelPendingSpectatorExit();

      if (canReuseRecvSession) {
        debug('onRoleChangeRequested: reuse spectator session', next.recvParams);

        return;
      }

      const operationalPrevious = pendingExit?.previous ?? previous;

      this.onRoleChanged({ previous: operationalPrevious, next });

      return;
    }

    if (this.pendingSpectatorExit !== undefined) {
      this.scheduleSpectatorExit({
        previous: this.pendingSpectatorExit.previous,
        next,
      });

      return;
    }

    if (previous.type === 'spectator' && isExitingSpectatorRole(previous, next)) {
      // Пока RecvSession ещё не создана, откладывать нечего: важно сразу
      // отменить deferred-команду, чтобы она не выполнилась после смены роли.
      if (this.recvSession === undefined) {
        this.onRoleChanged({ previous, next });

        return;
      }

      this.scheduleSpectatorExit({ previous, next });

      return;
    }

    this.onRoleChanged({ previous, next });
  };

  private scheduleSpectatorExit(roleChange: { previous: TCallRoleSpectator; next: TCallRole }) {
    this.pendingSpectatorExit = roleChange;

    if (this.spectatorExitTimeout !== undefined) {
      clearTimeout(this.spectatorExitTimeout);
    }

    this.spectatorExitTimeout = setTimeout(this.applyPendingSpectatorExit, SPECTATOR_EXIT_GRACE_MS);
  }

  private readonly applyPendingSpectatorExit = () => {
    const roleChange = this.pendingSpectatorExit;

    this.pendingSpectatorExit = undefined;
    this.spectatorExitTimeout = undefined;

    if (roleChange === undefined) {
      return;
    }

    this.onRoleChanged(roleChange);
  };

  private cancelPendingSpectatorExit() {
    if (this.spectatorExitTimeout !== undefined) {
      clearTimeout(this.spectatorExitTimeout);
    }

    this.spectatorExitTimeout = undefined;
    this.pendingSpectatorExit = undefined;
  }

  private readonly onRoleChanged = ({
    previous,
    next,
  }: {
    previous: TCallRole;
    next: TCallRole;
  }) => {
    debug('onRoleChanged', { previous, next });

    if (isExitingSpectatorRole(previous, next)) {
      this.stopRecvSession();
      this.deferredStartRecvSessionRunner.cancel();
      this.emitEventChangedRemoteStreamsConnected();
    }

    if (isEnteringSpectatorRole(previous, next)) {
      const params = next.recvParams;
      const inRoomCredentials = this.stateMachine.getInRoomCredentials();

      debug('onRoleChanged: isEnteringSpectatorRole', { inRoomCredentials });

      if (inRoomCredentials === undefined) {
        this.deferredStartRecvSessionRunner.set({
          audioId: params.audioId,
        });
      } else {
        this.startRecvSession({ audioChannel: params.audioId }).catch(() => {});
      }
    }

    if (isExitingAnySpectatorRole(previous, next)) {
      // Выход из роли зрителя: восстанавливаем битрейт отправителей
      this.mcuSession.restoreBitrateForSenders();
    }

    if (isEnteringAnySpectatorRole(previous, next)) {
      // Вход в роль зрителя: ограничиваем битрейт отправителей
      this.mcuSession.setMinBitrateForSenders();
    }
  };

  private subscribeContentedStreamEvents() {
    this.contentedStreamManager.on('available', this.emitEventChangedRemoteStreamsConnected);
    this.contentedStreamManager.on('not-available', this.emitEventChangedRemoteStreamsConnected);
  }

  private async renegotiateRecvSession() {
    const credentials = this.stateMachine.getInRoomCredentials();

    debug('renegotiateRecvSession', { credentials });

    if (credentials === undefined || this.recvSession === undefined) {
      return false;
    }

    return this.recvSession.renegotiate({
      conferenceNumber: credentials.conferenceForToken,
      token: credentials.token,
    });
  }

  private isCurrentRecvSession(session: RecvSession) {
    return this.recvSession === session;
  }
}

export default CallManager;
