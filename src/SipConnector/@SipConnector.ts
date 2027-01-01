import { IncomingResponse, C as JsSIP_C } from '@krivega/jssip';
import { EventEmitterProxy } from 'events-constructor';

import { ApiManager } from '@/ApiManager';
import { AutoConnectorManager } from '@/AutoConnectorManager';
import { CallManager } from '@/CallManager';
import { CallReconnectManager } from '@/CallReconnectManager';
import { CallSessionState } from '@/CallSessionState';
import { ConnectAndCallSessionManager } from '@/ConnectAndCallSession';
import { ConnectionManager } from '@/ConnectionManager';
import { ConnectionQueueManager } from '@/ConnectionQueueManager';
import { ContentedStreamManager } from '@/ContentedStreamManager';
import { IncomingCallManager } from '@/IncomingCallManager';
import resolveDebug from '@/logger';
import { PeerToPeerManager } from '@/PeerToPeerManager';
import { PresentationManager } from '@/PresentationManager';
import { SessionManager } from '@/SessionManager';
import { StatsManager } from '@/StatsManager';
import { resolveSendEncodings, sendOffer } from '@/tools';
import { createUaParser } from '@/tools/createUaParser';
import keepSingleH264VideoInSdp from '@/tools/keepSingleH264VideoInSdp';
import setCodecPreferences from '@/tools/setCodecPreferences';
import findVideoTrack from '@/utils/peerConnection/findVideoTrack';
import { VideoSendingBalancerManager } from '@/VideoSendingBalancerManager';
import { MainStreamHealthMonitor } from '../MainStreamHealthMonitor';
import { MainStreamRecovery } from '../MainStreamRecovery';
import {
  ONE_MEGABIT_IN_BITS,
  PREFERRED_MIME_TYPES_VIDEO_CODECS,
  VIDEO_BALANCER_OPTIONS,
} from './constants';
import { createEvents } from './events';

import type { IAutoConnectorOptions } from '@/AutoConnectorManager';
import type { TGetUri, TRecvQuality } from '@/CallManager';
import type { ICallReconnectOptions } from '@/CallReconnectManager';
import type {
  TConnectAndCallSessionParameters,
  TConnectAndCallSessionResult,
} from '@/ConnectAndCallSession';
import type { TOutboundVideoVerificationStrictness } from '@/StatsManager';
import type { TJsSIP } from '@/types';
import type { TContentHint, TOnAddedTransceiver } from '@/utils/peerConnection';
import type { IBalancerOptions } from '@/VideoSendingBalancer';
import type { TEventMap, TEventName } from './events';

const debug = resolveDebug('SipConnector');

class SipConnector extends EventEmitterProxy<TEventMap> {
  public readonly connectionManager: ConnectionManager;

  public readonly connectionQueueManager: ConnectionQueueManager;

  public readonly contentedStreamManager: ContentedStreamManager;

  public readonly callManager: CallManager;

  public readonly autoConnectorManager: AutoConnectorManager;

  public readonly callReconnectManager: CallReconnectManager;

  public readonly apiManager: ApiManager;

  public readonly incomingCallManager: IncomingCallManager;

  public readonly presentationManager: PresentationManager;

  public readonly statsManager: StatsManager;

  public readonly videoSendingBalancerManager: VideoSendingBalancerManager;

  public readonly sessionManager: SessionManager;

  public readonly mainStreamHealthMonitor: MainStreamHealthMonitor;

  private readonly callSessionState: CallSessionState;

  private readonly peerToPeerManager: PeerToPeerManager;

  private readonly mainStreamRecovery: MainStreamRecovery;

  private readonly preferredMimeTypesVideoCodecs?: string[];

  private readonly excludeMimeTypesVideoCodecs?: string[];

  private activeConnectAndCallSession: ConnectAndCallSessionManager | undefined;

  public constructor(
    { JsSIP }: { JsSIP: TJsSIP },
    {
      preferredMimeTypesVideoCodecs,
      excludeMimeTypesVideoCodecs,
      videoBalancerOptions,
      autoConnectorOptions,
      callReconnectOptions,
      numberOfConnectionAttempts,
      minConsecutiveProblemSamplesCount,
      throttleRecoveryTimeout,
    }: {
      preferredMimeTypesVideoCodecs?: string[];
      excludeMimeTypesVideoCodecs?: string[];
      videoBalancerOptions?: Omit<IBalancerOptions, 'getMaxResolution' | 'isExcludedSender'>;
      autoConnectorOptions?: IAutoConnectorOptions;
      callReconnectOptions?: ICallReconnectOptions;
      numberOfConnectionAttempts?: number;
      minConsecutiveProblemSamplesCount?: number;
      throttleRecoveryTimeout?: number;
    } = {},
  ) {
    super(createEvents());

    this.preferredMimeTypesVideoCodecs =
      preferredMimeTypesVideoCodecs ?? PREFERRED_MIME_TYPES_VIDEO_CODECS;
    this.excludeMimeTypesVideoCodecs = excludeMimeTypesVideoCodecs;
    this.apiManager = new ApiManager();
    this.connectionManager = new ConnectionManager({ JsSIP }, { numberOfConnectionAttempts });

    const { isFirefox, browserVersionParsed } = createUaParser();
    const { major = 0 } = browserVersionParsed;

    if (isFirefox && major >= 104 && major < 138) {
      this.connectionManager.on('newRTCSession', ({ session }) => {
        session.on('sdp', (event) => {
          if (event.originator === 'local') {
            // eslint-disable-next-line no-param-reassign -- JsSIP sends the SDP from the event.
            event.sdp = keepSingleH264VideoInSdp(event.sdp);
          }
        });
      });
    }

    this.connectionQueueManager = new ConnectionQueueManager({
      connectionManager: this.connectionManager,
    });
    this.contentedStreamManager = new ContentedStreamManager();
    this.callSessionState = new CallSessionState();

    const isPresentationSender = (sender: RTCRtpSender) => {
      return this.presentationManager.isPresentationSender(sender);
    };

    this.callManager = new CallManager(
      { contentedStreamManager: this.contentedStreamManager },
      {
        sendOffer: this.sendOffer,
        waitForSignaling: this.waitForSignaling,
        isPresentationSender,
        getSipServerUrl: () => {
          return this.connectionManager.getConnectionConfiguration()?.sipServerUrl;
        },
      },
      { callSessionState: this.callSessionState },
    );
    this.incomingCallManager = new IncomingCallManager(this.connectionManager);
    this.presentationManager = new PresentationManager({
      callManager: this.callManager,
      maxBitrate: ONE_MEGABIT_IN_BITS,
      onTrackEnded: async () => {
        await this.stopPresentation();
      },
    });
    this.statsManager = new StatsManager({
      callManager: this.callManager,
      apiManager: this.apiManager,
    });
    this.autoConnectorManager = new AutoConnectorManager(
      {
        connectionQueueManager: this.connectionQueueManager,
        connectionManager: this.connectionManager,
        callManager: this.callManager,
      },
      autoConnectorOptions,
    );
    this.callReconnectManager = new CallReconnectManager(
      {
        callManager: this.callManager,
        connectionManager: this.connectionManager,
      },
      callReconnectOptions,
    );
    this.videoSendingBalancerManager = new VideoSendingBalancerManager(
      this.callManager,
      this.apiManager,
      {
        ...(videoBalancerOptions ?? VIDEO_BALANCER_OPTIONS),
        getMaxResolution: this.getMaxAvailableResolution.bind(this),
        // Без камеры первый video sender с треком — демонстрация: её кадр держит PresentationManager
        isExcludedSender: isPresentationSender,
      },
    );
    this.mainStreamHealthMonitor = new MainStreamHealthMonitor(
      this.statsManager,
      this.callManager,
      minConsecutiveProblemSamplesCount,
    );
    this.mainStreamRecovery = new MainStreamRecovery(this.callManager, throttleRecoveryTimeout);
    this.sessionManager = new SessionManager({
      connectionManager: this.connectionManager,
      callManager: this.callManager,
      incomingCallManager: this.incomingCallManager,
      presentationManager: this.presentationManager,
      autoConnectorManager: this.autoConnectorManager,
      callReconnectManager: this.callReconnectManager,
      callSessionState: this.callSessionState,
    });

    this.callManager.subscribeToApiEvents(this.apiManager);
    this.contentedStreamManager.subscribeToApiEvents(this.apiManager);
    this.apiManager.subscribe({
      connectionManager: this.connectionManager,
      callManager: this.callManager,
    });
    this.peerToPeerManager = new PeerToPeerManager();
    this.peerToPeerManager.subscribe({
      connectionManager: this.connectionManager,
      callManager: this.callManager,
      apiManager: this.apiManager,
    });
    this.subscribe();
  }

  public get requestedConnection() {
    return this.connectionManager.requested;
  }

  public get isPendingConnect() {
    return this.connectionManager.isPendingConnect;
  }

  public get isPendingInitUa() {
    return this.connectionManager.isPendingInitUa;
  }

  public get connectionState() {
    return this.connectionManager.connectionState;
  }

  public get isRegistered() {
    return this.connectionManager.isRegistered;
  }

  public get isRegisterConfig() {
    return this.connectionManager.isRegisterConfig;
  }

  public get socket() {
    return this.connectionManager.socket;
  }

  public get requestedCall() {
    return this.callManager.requested;
  }

  public get connection() {
    return this.callManager.connection;
  }

  public get isCallActive() {
    return this.callManager.isCallActive;
  }

  public get localPorts() {
    return this.callManager.localPorts;
  }

  public get remoteCallerData(): IncomingCallManager['remoteCallerData'] {
    return this.incomingCallManager.remoteCallerData;
  }

  public get isAvailableIncomingCall(): IncomingCallManager['isAvailableIncomingCall'] {
    return this.incomingCallManager.isAvailableIncomingCall;
  }

  private get isDirectP2PRoom(): boolean {
    return this.callManager.isDirectP2PRoom;
  }

  private get isPresentationCall(): boolean {
    return this.callManager.isPresentationCall;
  }

  private get isOptionalPresentationPermission(): boolean {
    return this.isDirectP2PRoom || this.isPresentationCall;
  }

  public connect: ConnectionManager['connect'] = async (...args) => {
    return this.connectionQueueManager.connect(...args);
  };

  public disconnect = async () => {
    const activeSession = this.activeConnectAndCallSession;

    if (activeSession !== undefined) {
      try {
        await activeSession.disconnect();
      } finally {
        this.clearActiveConnectAndCallSession(activeSession);
      }

      return;
    }

    this.callReconnectManager.disarm('manual');
    this.callReconnectManager.cancelCurrentAttempt();

    if (this.requestedCall || this.isCallActive) {
      await this.endCallWithoutSessionRouting().catch((error: unknown) => {
        debug('disconnect: failed to end active call', error);
      });
    }

    return this.connectionQueueManager.disconnect();
  };

  public register = async () => {
    return this.connectionManager.register();
  };

  public unregister = async () => {
    return this.connectionManager.unregister();
  };

  public tryRegister = async () => {
    return this.connectionManager.tryRegister();
  };

  public sendOptions = async (
    target: Parameters<ConnectionManager['sendOptions']>[0],
    body?: Parameters<ConnectionManager['sendOptions']>[1],
    extraHeaders?: Parameters<ConnectionManager['sendOptions']>[2],
  ) => {
    return this.connectionManager.sendOptions(target, body, extraHeaders);
  };

  public ping = async (
    body?: Parameters<ConnectionManager['ping']>[0],
    extraHeaders?: Parameters<ConnectionManager['ping']>[1],
  ) => {
    return this.connectionManager.ping(body, extraHeaders);
  };

  public checkTelephony: ConnectionManager['checkTelephony'] = async (parameters) => {
    return this.connectionManager.checkTelephony(parameters);
  };

  public isConfigured = () => {
    return this.connectionManager.isConfigured();
  };

  public getConnectionConfiguration = () => {
    return this.connectionManager.getConnectionConfiguration();
  };

  public getUri: TGetUri = (id: string) => {
    return this.connectionManager.getUri(id);
  };

  public startAutoConnect = async (
    ...args: Parameters<AutoConnectorManager['start']>
  ): Promise<Awaited<ReturnType<AutoConnectorManager['start']>>> => {
    return this.autoConnectorManager.start(...args);
  };

  public stopAutoConnect: AutoConnectorManager['stop'] = async () => {
    return this.autoConnectorManager.stop();
  };

  public connectAndCallToServer = async (
    parameters: TConnectAndCallSessionParameters,
  ): Promise<TConnectAndCallSessionResult> => {
    if (this.activeConnectAndCallSession !== undefined) {
      return {
        configuration: undefined,
        isSuccessful: false,
        peerConnection: undefined,
        reason: 'session-active',
        session: undefined,
      };
    }

    const session = new ConnectAndCallSessionManager({
      autoConnectorManager: this.autoConnectorManager,
      callReconnectManager: this.callReconnectManager,
      connectionManager: this.connectionManager,
      teardown: {
        endCall: this.endCallWithoutSessionRouting,
        isCallOngoing: () => {
          return this.requestedCall || this.isCallActive;
        },
      },
    });

    this.activeConnectAndCallSession = session;

    try {
      const result = await session.start(parameters);

      if (!result.isSuccessful) {
        this.clearActiveConnectAndCallSession(session);

        return {
          ...result,
          session: undefined,
        };
      }

      this.clearActiveConnectAndCallSessionWhenClosed(session);

      return {
        ...result,
        session,
      };
    } catch (error) {
      this.clearActiveConnectAndCallSession(session);
      throw error;
    }
  };

  public call = async (
    params: Omit<Parameters<CallManager['startCall']>[2], 'isPresentationCall'>,
    options: { autoRedial?: boolean } = {},
  ) => {
    const { mediaStream, onAddedTransceiver, sendEncodings, ...rest } = params;
    const partName =
      params.partName ?? this.connectionManager.getConnectionConfiguration()?.partName;
    const resolvedParams = {
      ...rest,
      mediaStream,
      partName,
      sendEncodings: this.resolveMainStreamSendEncodings(mediaStream, sendEncodings),
      onAddedTransceiver: this.resolveHandleAddTransceiver(onAddedTransceiver),
    };

    // Новый звонок заменяет идущий цикл перезвона: иначе его попытка отправит второй INVITE.
    this.callReconnectManager.disarm('manual');

    if (options.autoRedial === true) {
      this.callReconnectManager.arm({
        getCallParameters: async () => {
          return resolvedParams;
        },
      });
    }

    return this.callManager.startCall(
      () => {
        return this.connectionManager.getUaProtected();
      },
      this.getUri,
      resolvedParams,
    );
  };

  public hangUp: CallManager['endCall'] = async () => {
    const activeSession = this.activeConnectAndCallSession;

    if (activeSession !== undefined) {
      try {
        await activeSession.hangUp();
      } finally {
        this.clearActiveConnectAndCallSession(activeSession);
      }

      return;
    }

    this.callReconnectManager.disarm('local-hangup');

    return this.endCallWithoutSessionRouting();
  };

  public armCallAutoRedial: CallReconnectManager['arm'] = (parameters) => {
    this.callReconnectManager.arm(parameters);
  };

  public disarmCallAutoRedial: CallReconnectManager['disarm'] = (reason) => {
    this.callReconnectManager.disarm(reason);
  };

  public forceCallReconnect: CallReconnectManager['forceReconnect'] = () => {
    this.callReconnectManager.forceReconnect();
  };

  public cancelCurrentCallReconnectAttempt: CallReconnectManager['cancelCurrentAttempt'] = () => {
    this.callReconnectManager.cancelCurrentAttempt();
  };

  public answerToIncomingCall = async (
    params: Parameters<CallManager['answerToIncomingCall']>[1],
  ) => {
    const { mediaStream, onAddedTransceiver, sendEncodings, ...rest } = params;
    const partName =
      params.partName ?? this.connectionManager.getConnectionConfiguration()?.partName;

    // Ответ заменяет идущий цикл перезвона: иначе он остался бы вооружён параметрами прежнего звонка.
    this.callReconnectManager.disarm('manual');

    return this.callManager.answerToIncomingCall(
      this.incomingCallManager.extractIncomingRTCSession,
      {
        ...rest,
        mediaStream,
        partName,
        sendEncodings: this.resolveMainStreamSendEncodings(mediaStream, sendEncodings),
        onAddedTransceiver: this.resolveHandleAddTransceiver(onAddedTransceiver),
      },
    );
  };

  public declineToIncomingCall: IncomingCallManager['declineToIncomingCall'] = async (...args) => {
    return this.incomingCallManager.declineToIncomingCall(...args);
  };

  public getEstablishedRTCSession: CallManager['getEstablishedRTCSession'] = () => {
    return this.callManager.getEstablishedRTCSession();
  };

  public getRemoteStreams: CallManager['getRemoteStreams'] = () => {
    return this.callManager.getRemoteStreams();
  };

  public getRecvQuality: CallManager['getRecvQuality'] = () => {
    return this.callManager.getRecvQuality();
  };

  public setRecvQuality: CallManager['setRecvQuality'] = async (quality: TRecvQuality) => {
    return this.callManager.setRecvQuality(quality);
  };

  public applyQuality: CallManager['applyQuality'] = async (quality: TRecvQuality) => {
    return this.callManager.applyQuality(quality);
  };

  /**
   * Заменяет локальный media stream в активной MCU-сессии.
   *
   * Опциональная верификация (`waitForOutboundVideoPackets: true`):
   * 1. Сначала выполняется обычный `callManager.replaceMediaStream` (replaceTrack / reinvite).
   * 2. Затем `statsManager.waitForOutboundVideoPackets` ждёт подтверждения из WebRTC stats,
   *    что outbound-rtp реально шлёт данные с video track из переданного `mediaStream`.
   * 3. Режим строгости задаётся через `waitForOutboundVideoPacketsStrictness`
   *    (`fast` | `normal` | `strict`, по умолчанию в StatsManager — `normal`).
   *
   * Опции wait не передаются в RTC-сессию — они обрабатываются только на уровне SipConnector.
   */
  public replaceMediaStream = async (
    mediaStream: Parameters<CallManager['replaceMediaStream']>[0],
    options?: Parameters<CallManager['replaceMediaStream']>[1] & {
      waitForOutboundVideoPackets?: boolean;
      waitForOutboundVideoPacketsTimeout?: number;
      waitForOutboundVideoPacketsStrictness?: TOutboundVideoVerificationStrictness;
    },
  ): Promise<void> => {
    const {
      waitForOutboundVideoPackets: shouldWaitForOutboundVideoPackets,
      waitForOutboundVideoPacketsTimeout,
      waitForOutboundVideoPacketsStrictness,
      sendEncodings,
      ...replaceMediaStreamOptions
    } = options ?? {};

    await this.callManager.replaceMediaStream(mediaStream, {
      ...replaceMediaStreamOptions,
      sendEncodings: this.resolveMainStreamSendEncodings(mediaStream, sendEncodings),
    });

    if (shouldWaitForOutboundVideoPackets !== true) {
      return;
    }

    const videoTrack = findVideoTrack(mediaStream);

    if (videoTrack === undefined) {
      throw new Error('waitForOutboundVideoPackets requires a video track in mediaStream');
    }

    // Ждём подтверждения в stats: track id + накопленные дельты от baseline (см. StatsManager).
    await this.statsManager.waitForOutboundVideoPackets(videoTrack.id, {
      timeout: waitForOutboundVideoPacketsTimeout,
      strictness: waitForOutboundVideoPacketsStrictness,
    });
  };

  public async startPresentation(
    videoTrack: MediaStreamVideoTrack,
    options: {
      isNeedReinvite?: boolean;
      contentHint?: TContentHint;
      degradationPreference?: RTCDegradationPreference;
      sendEncodings?: RTCRtpEncodingParameters[];
      onAddedTransceiver?: TOnAddedTransceiver;
      callLimit?: number;
    } = {},
  ): Promise<MediaStreamVideoTrack> {
    const { callLimit, onAddedTransceiver, ...rest } = options;

    return this.presentationManager.startPresentation(
      async (signal) => {
        // Иначе INFO уйдёт в зависший WebSocket и будет ждать таймаута транзакции
        if (!(await this.waitForSignaling())) {
          throw new Error('Signaling is not ready');
        }

        // У отменённого до отправки INFO старта нет серверного состояния для сброса.
        if (signal.aborted) {
          throw new Error('Presentation start is canceled');
        }

        await (this.isOptionalPresentationPermission
          ? this.apiManager.sendAvailableContentedStream()
          : this.apiManager.askPermissionToStartPresentation());
      },
      videoTrack,
      {
        ...rest,
        maxResolution: this.getMaxAvailableResolution(),
        onAddedTransceiver: this.resolveHandleAddTransceiver(onAddedTransceiver),
      },
      callLimit === undefined ? undefined : { callLimit },
    );
  }

  public async stopPresentation(): Promise<MediaStreamVideoTrack | undefined> {
    return this.presentationManager.stopPresentation(async () => {
      await (this.isOptionalPresentationPermission
        ? this.apiManager.sendNotAvailableContentedStream()
        : this.apiManager.sendStoppedPresentation());
    });
  }

  public async updatePresentation(
    videoTrack: MediaStreamVideoTrack,
    options: {
      isNeedReinvite?: boolean;
      contentHint?: TContentHint;
      degradationPreference?: RTCDegradationPreference;
      sendEncodings?: RTCRtpEncodingParameters[];
      onAddedTransceiver?: TOnAddedTransceiver;
    } = {},
  ): Promise<MediaStreamVideoTrack | undefined> {
    const { onAddedTransceiver, ...rest } = options;

    return this.presentationManager.updatePresentation(
      async () => {
        await (this.isOptionalPresentationPermission
          ? this.apiManager.sendAvailableContentedStream()
          : this.apiManager.askPermissionToStartPresentation());
      },
      videoTrack,
      {
        ...rest,
        maxResolution: this.getMaxAvailableResolution(),
        onAddedTransceiver: this.resolveHandleAddTransceiver(onAddedTransceiver),
      },
    );
  }

  public async waitChannels(...args: Parameters<ApiManager['waitChannels']>) {
    return this.apiManager.waitChannels(...args);
  }

  public async waitSyncMediaState(...args: Parameters<ApiManager['waitSyncMediaState']>) {
    return this.apiManager.waitSyncMediaState(...args);
  }

  public async sendDTMF(...args: Parameters<ApiManager['sendDTMF']>) {
    return this.apiManager.sendDTMF(...args);
  }

  public async sendChannels(...args: Parameters<ApiManager['sendChannels']>) {
    return this.apiManager.sendChannels(...args);
  }

  public async sendMediaState(...args: Parameters<ApiManager['sendMediaState']>) {
    return this.apiManager.sendMediaState(...args);
  }

  public async sendRefusalToTurnOn(...args: Parameters<ApiManager['sendRefusalToTurnOn']>) {
    return this.apiManager.sendRefusalToTurnOn(...args);
  }

  public async sendRefusalToTurnOnMic(...args: Parameters<ApiManager['sendRefusalToTurnOnMic']>) {
    return this.apiManager.sendRefusalToTurnOnMic(...args);
  }

  public async sendRefusalToTurnOnCam(...args: Parameters<ApiManager['sendRefusalToTurnOnCam']>) {
    return this.apiManager.sendRefusalToTurnOnCam(...args);
  }

  public async askPermissionToEnableCam(
    ...args: Parameters<ApiManager['askPermissionToEnableCam']>
  ) {
    return this.apiManager.askPermissionToEnableCam(...args);
  }

  public setMinConsecutiveProblemSamplesCount = (minConsecutiveProblemSamplesCount: number) => {
    this.mainStreamHealthMonitor.setMinConsecutiveProblemSamplesCount(
      minConsecutiveProblemSamplesCount,
    );
  };

  public setThrottleRecoveryTimeout = (throttleRecoveryTimeout: number) => {
    this.mainStreamRecovery.setThrottleRecoveryTimeout(throttleRecoveryTimeout);
  };

  private readonly endCallWithoutSessionRouting: CallManager['endCall'] = async () => {
    return this.callManager.endCall();
  };

  private clearActiveConnectAndCallSession(session: ConnectAndCallSessionManager): void {
    if (this.activeConnectAndCallSession === session) {
      this.activeConnectAndCallSession = undefined;
    }
  }

  private clearActiveConnectAndCallSessionWhenClosed(session: ConnectAndCallSessionManager): void {
    session
      .waitUntilClosed()
      .then(() => {
        this.clearActiveConnectAndCallSession(session);
      })
      .catch((error: unknown) => {
        debug('failed to release connect and call session', error);
      });
  }

  private subscribeDisconnectedFromOutOfCall() {
    this.connectionManager.on('disconnected', () => {
      if (!this.isCallActive) {
        this.events.trigger('disconnected-from-out-of-call', {});
      }
    });
  }

  private subscribeConnectedWithConfigurationFromOutOfCall() {
    this.connectionManager.on('connected-with-configuration', (config) => {
      if (!this.isCallActive) {
        this.events.trigger('connected-with-configuration-from-out-of-call', config);
      }
    });
  }

  private mayBeStopPresentationAndNotify() {
    if (this.presentationManager.isPresentationInProcess) {
      this.stopPresentation().catch(() => {
        // Игнорируем ошибки при остановке презентации
      });

      this.events.trigger('stopped-presentation-by-server-command', {});
    }
  }

  private subscribeToApiEvents() {
    this.apiManager.on('participant:move-request-to-participants', () => {
      this.callSessionState.setCallRoleParticipant();
    });
    this.apiManager.on('participant:move-request-to-spectators-synthetic', (params) => {
      this.callSessionState.setCallRoleSpectatorSynthetic(params.isAvailableSendingMedia);
      this.mayBeStopPresentationAndNotify();
    });
    this.apiManager.on(
      'participant:move-request-to-spectators-with-audio-id',
      ({ audioId, isAvailableSendingMedia }) => {
        this.callSessionState.setCallRoleSpectator({ audioId }, isAvailableSendingMedia);
        this.mayBeStopPresentationAndNotify();
      },
    );
    this.apiManager.on('presentation:must-stop', () => {
      this.mayBeStopPresentationAndNotify();
    });

    this.apiManager.on('failed-send-room-direct-p2p', ({ error }: { error: unknown }) => {
      const message = new IncomingResponse();

      message.body = error instanceof Error ? error.message : String(error);

      const cause = JsSIP_C.causes.INTERNAL_ERROR;

      this.callManager.failed(message, cause).catch((endCallError: unknown) => {
        debug('Failed to end call after failed:', endCallError);
      });
    });
  }

  private readonly sendOffer = async (
    params: {
      conferenceNumber: string;
      token: string;
      quality: 'low' | 'medium' | 'high';
      audioChannel: string;
    },
    offer: RTCSessionDescriptionInit,
  ): Promise<RTCSessionDescription> => {
    const connectionConfig = this.connectionManager.getConnectionConfiguration();
    const serverUrl = connectionConfig?.sipServerUrl;

    if (serverUrl === undefined) {
      throw new Error('No sipServerUrl for sendOffer');
    }

    return sendOffer({
      serverUrl,
      offer,
      token: params.token,
      conferenceNumber: params.conferenceNumber,
      quality: params.quality,
      audio: params.audioChannel,
    });
  };

  // AutoConnectorManager создаётся после CallManager, поэтому проверка читает его лениво
  private readonly waitForSignaling = async (): Promise<boolean> => {
    return this.autoConnectorManager.waitForSignaling();
  };

  private setCodecPreferences(transceiver: RTCRtpTransceiver) {
    setCodecPreferences(transceiver, {
      preferredMimeTypesVideoCodecs: this.preferredMimeTypesVideoCodecs,
      excludeMimeTypesVideoCodecs: this.excludeMimeTypesVideoCodecs,
    });
  }

  private subscribe() {
    this.bridgeEvents('auto-connect', this.autoConnectorManager);
    this.bridgeEvents('call-reconnect', this.callReconnectManager);
    this.bridgeEvents('connection', this.connectionManager);
    this.bridgeEvents('call', this.callManager);
    this.bridgeEvents('api', this.apiManager);
    this.bridgeEvents('incoming-call', this.incomingCallManager);
    this.bridgeEvents('presentation', this.presentationManager);
    this.bridgeEvents('stats', this.statsManager);
    this.bridgeEvents('video-balancer', this.videoSendingBalancerManager);
    this.bridgeEvents('main-stream-health', this.mainStreamHealthMonitor);
    this.bridgeEvents('session', this.sessionManager);

    this.subscribeToApiEvents();
    this.subscribeDisconnectedFromOutOfCall();
    this.subscribeConnectedWithConfigurationFromOutOfCall();
    this.subscribeToMainStreamHealthMonitorEvents();
  }

  private subscribeToMainStreamHealthMonitorEvents() {
    this.mainStreamHealthMonitor.on('inbound-video-problem-detected', ({ reason }) => {
      debug('detected inbound video problem', { reason });
      this.mainStreamRecovery.recover();
    });
  }

  private readonly bridgeEvents = <T extends string>(
    prefix: string,
    source: {
      events: {
        eachTriggers: (handler: (trigger: unknown, eventName: T) => void) => void;
      };
      on: (eventName: T, handler: (data: unknown) => void) => unknown;
    },
  ): void => {
    source.events.eachTriggers((_trigger, eventName) => {
      source.on(eventName, (event: unknown) => {
        this.events.trigger(`${prefix}:${eventName}` as TEventName, event);
      });
    });
  };

  private readonly resolveHandleAddTransceiver = (onAddedTransceiver?: TOnAddedTransceiver) => {
    return async (transceiver: RTCRtpTransceiver, track: MediaStreamTrack) => {
      this.setCodecPreferences(transceiver);
      await onAddedTransceiver?.(transceiver, track);
    };
  };

  private getMaxAvailableResolution() {
    return this.connectionManager.getConnectionConfiguration()?.maxAvailableResolution;
  }

  private readonly resolveMainStreamSendEncodings = (
    mediaStream: MediaStream | undefined,
    sendEncodings?: RTCRtpEncodingParameters[],
  ): RTCRtpEncodingParameters[] | undefined => {
    if (mediaStream === undefined) {
      return sendEncodings;
    }

    const videoTrack = findVideoTrack(mediaStream);

    if (videoTrack === undefined) {
      return sendEncodings;
    }

    return resolveSendEncodings({
      videoTrack,
      sendEncodings,
      maxResolution: this.getMaxAvailableResolution(),
    });
  };
}

export default SipConnector;
