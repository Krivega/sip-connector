import { resolveCallEndEvent } from '@/DisconnectCause';
import resolveDebug from '@/logger';
import { prepareMediaStream } from '@/tools';
import { replaceMediaStreamInConnection } from '@/utils/peerConnection';
import BitrateStateManager from './BitrateStateManager';
import { ECallCause } from './causes';
import { SESSION_JSSIP_EVENT_NAMES } from './events';
import { createPartNameExtraHeader } from './partName';

import type { EndEvent, RTCSession, RenegotiateOptions } from '@krivega/jssip';
import type { TEvents } from './events';
import type { IMCUSession } from './types';

export type TRestartIceOptions = RenegotiateOptions;

const debug = resolveDebug('CallManager: MCUSession');

const renegotiateSession = async (rtcSession: RTCSession): Promise<boolean> => {
  return rtcSession.renegotiate();
};

export class MCUSession implements IMCUSession {
  protected readonly events: TEvents;

  protected rtcSession?: RTCSession;

  private readonly disposers = new Set<() => void>();

  private pcConfig?: { iceServers?: RTCIceServer[] };

  private localMediaStream?: MediaStream;

  // Менеджер состояния битрейта
  private readonly bitrateStateManager = new BitrateStateManager();

  private readonly waitForSignaling: () => Promise<boolean>;

  private pendingRenegotiation?: { session: RTCSession };

  private reinvitesInProgress = 0;

  public constructor(events: TEvents, waitForSignaling: () => Promise<boolean>) {
    this.events = events;
    this.waitForSignaling = waitForSignaling;
    events.on('failed', this.handleEnded);
    events.on('ended', this.handleEnded);
  }

  public get connection(): RTCPeerConnection | undefined {
    const connection = this.rtcSession?.connection;

    return connection;
  }

  public get isCallActive(): boolean {
    return this.rtcSession?.isEstablished() === true;
  }

  public getEstablishedRTCSession = (): RTCSession | undefined => {
    return this.rtcSession?.isEstablished() === true ? this.rtcSession : undefined;
  };

  public getPcConfig(): { iceServers?: RTCIceServer[] } | undefined {
    return this.pcConfig;
  }

  public async renegotiate(): Promise<boolean> {
    return this.sendReinvite(renegotiateSession);
  }

  // Вызывается по успешному ping: сигнализация подтверждена, поэтому re-INVITE уходит без повторной проверки
  public async renegotiateIfPending(): Promise<boolean> {
    const { pendingRenegotiation } = this;

    if (
      pendingRenegotiation === undefined ||
      pendingRenegotiation.session !== this.getEstablishedRTCSession()
    ) {
      return false;
    }

    // Ждущий проверки re-INVITE или идущая досылка сами отправят актуальный SDP
    if (this.reinvitesInProgress > 0) {
      debug('renegotiateIfPending: skip, another re-INVITE is in progress');

      return false;
    }

    debug('renegotiateIfPending: resend re-INVITE');

    return this.sendAndConfirmRenegotiation(pendingRenegotiation.session, renegotiateSession);
  }

  public startCall: IMCUSession['startCall'] = async (
    ua,
    getUri,
    {
      number,
      mediaStream,
      partName,
      extraHeaders = [],
      iceServers,
      directionVideo,
      directionAudio,
      contentHint,
      offerToReceiveAudio = true,
      offerToReceiveVideo = true,
      degradationPreference,
      sendEncodings,
      onAddedTransceiver,
    },
  ) => {
    const partNameExtraHeaders = createPartNameExtraHeader(partName);

    return new Promise<RTCPeerConnection>((resolve, reject) => {
      this.handleCall()
        .then(resolve)
        .catch((error: unknown) => {
          reject(error as Error);
        });

      this.pcConfig = { iceServers };

      const preparedMediaStream = prepareMediaStream(mediaStream, {
        directionVideo,
        directionAudio,
        contentHint,
      });

      this.localMediaStream = preparedMediaStream;
      this.rtcSession = ua.call(getUri(number), {
        mediaStream: preparedMediaStream,
        pcConfig: {
          iceServers,
        },
        rtcOfferConstraints: {
          offerToReceiveAudio,
          offerToReceiveVideo,
        },
        // необходимо передавать в методе call, чтобы подписаться на события peerconnection,
        // так как в методе call создается RTCSession
        // и после создания нет возможности подписаться на события peerconnection через subscribeToSessionEvents
        eventHandlers: this.getSessionEventHandlers(),
        extraHeaders: [...partNameExtraHeaders, ...extraHeaders],
        directionVideo,
        directionAudio,
        degradationPreference,
        sendEncodings,
        onAddedTransceiver,
      });
    });
  };

  public async endCall(onByeConfirmed?: () => void): Promise<void> {
    const { rtcSession } = this;

    if (rtcSession && !rtcSession.isEnded()) {
      return rtcSession.terminateAsync({
        cause: ECallCause.CANCELED,
        byeEventHandlers: { onSuccessResponse: onByeConfirmed },
      });
    }

    return undefined;
  }

  public answerToIncomingCall: IMCUSession['answerToIncomingCall'] = async (
    rtcSession: RTCSession,
    {
      mediaStream,
      partName,
      extraHeaders = [],
      iceServers,
      directionVideo,
      directionAudio,
      offerToReceiveAudio,
      offerToReceiveVideo,
      contentHint,
      degradationPreference,
      sendEncodings,
      onAddedTransceiver,
    },
  ): Promise<RTCPeerConnection> => {
    const partNameExtraHeaders = createPartNameExtraHeader(partName);

    return new Promise<RTCPeerConnection>((resolve, reject) => {
      try {
        this.rtcSession = rtcSession;

        this.subscribeToSessionEvents(rtcSession);
        this.handleCall()
          .then(resolve)
          .catch((error: unknown) => {
            reject(error as Error);
          });

        this.pcConfig = { iceServers };

        const preparedMediaStream = prepareMediaStream(mediaStream, {
          directionVideo,
          directionAudio,
          contentHint,
        });

        this.localMediaStream = preparedMediaStream;
        rtcSession.answer({
          pcConfig: {
            iceServers,
          },
          rtcOfferConstraints: {
            offerToReceiveAudio,
            offerToReceiveVideo,
          },
          mediaStream: preparedMediaStream,
          extraHeaders: [...partNameExtraHeaders, ...extraHeaders],
          directionVideo,
          directionAudio,
          degradationPreference,
          sendEncodings,
          onAddedTransceiver,
        });
      } catch (error) {
        reject(error as Error);
      }
    });
  };

  public async replaceMediaStream(
    mediaStream: Parameters<IMCUSession['replaceMediaStream']>[0],
    options?: Parameters<IMCUSession['replaceMediaStream']>[1] & {
      isExcludedSender?: (sender: RTCRtpSender) => boolean;
    },
  ): Promise<void> {
    if (!this.rtcSession) {
      throw new Error('No rtcSession established');
    }

    const { connection } = this;

    if (connection === undefined) {
      throw new Error('No connection established');
    }

    const { contentHint, ...replaceOptions } = options ?? {};
    const preparedMediaStream = prepareMediaStream(mediaStream, { contentHint });

    if (preparedMediaStream === undefined) {
      throw new Error('No preparedMediaStream');
    }

    debug('replaceMediaStream');

    this.localMediaStream = await replaceMediaStreamInConnection({
      connection,
      stream: preparedMediaStream,
      localMediaStream: this.localMediaStream,
      // Потоки уже заменены локально и остаются: сервер получит их только с досланным re-INVITE
      renegotiate: async () => {
        return this.sendReinvite(renegotiateSession, { resendWhenSignalingRestored: true });
      },
      options: replaceOptions,
    });
  }

  public async restartIce(options?: TRestartIceOptions): Promise<boolean> {
    return this.sendReinvite(async (rtcSession) => {
      return rtcSession.restartIce(options);
    });
  }

  /**
   * Устанавливает минимальный битрейт для указанных типов потоков
   * @param kinds - типы потоков ('audio' | 'video' | 'all')
   */
  public setMinBitrateForSenders(kinds: 'audio' | 'video' | 'all' = 'all'): void {
    this.bitrateStateManager
      .setMinBitrateForSenders(this.connection, kinds)
      .catch((error: unknown) => {
        debug('setMinBitrateForSenders', error as Error);
      });
  }

  /**
   * Восстанавливает предыдущий битрейт для указанных типов потоков
   * @param kinds - типы потоков ('audio' | 'video' | 'all')
   */
  public restoreBitrateForSenders(kinds: 'audio' | 'video' | 'all' = 'all'): void {
    this.bitrateStateManager
      .restoreBitrateForSenders(this.connection, kinds)
      .catch((error: unknown) => {
        debug('restoreBitrateForSenders', error as Error);
      });
  }

  public readonly reset: () => void = () => {
    delete this.rtcSession;
    delete this.pcConfig;
    delete this.localMediaStream;
    delete this.pendingRenegotiation;
    this.unsubscribeFromSessionEvents();
    this.bitrateStateManager.clearAll();
  };

  // Re-INVITE с ошибкой транспорта JsSIP завершает звонок, поэтому без подтверждённой сигнализации он не отправляется
  private async sendReinvite(
    send: (rtcSession: RTCSession) => Promise<boolean>,
    { resendWhenSignalingRestored = false }: { resendWhenSignalingRestored?: boolean } = {},
  ): Promise<boolean> {
    const { rtcSession } = this;

    if (rtcSession === undefined) {
      throw new Error('No rtcSession established');
    }

    let isSignalingReady: boolean;

    this.reinvitesInProgress += 1;

    try {
      isSignalingReady = await this.waitForSignaling();
    } finally {
      this.reinvitesInProgress -= 1;
    }

    if (resendWhenSignalingRestored && this.getEstablishedRTCSession() === rtcSession) {
      this.pendingRenegotiation = { session: rtcSession };
    }

    if (!isSignalingReady) {
      debug('re-INVITE is not sent: signaling is not ready');

      return false;
    }

    return this.sendAndConfirmRenegotiation(rtcSession, send);
  }

  private async sendAndConfirmRenegotiation(
    rtcSession: RTCSession,
    send: (session: RTCSession) => Promise<boolean>,
  ): Promise<boolean> {
    const { pendingRenegotiation } = this;

    this.reinvitesInProgress += 1;

    try {
      const isSent = await send(rtcSession);

      if (
        isSent &&
        pendingRenegotiation?.session === rtcSession &&
        this.pendingRenegotiation === pendingRenegotiation
      ) {
        delete this.pendingRenegotiation;
      }

      return isSent;
    } finally {
      this.reinvitesInProgress -= 1;
    }
  }

  private readonly handleCall = async (): Promise<RTCPeerConnection> => {
    return new Promise((resolve, reject) => {
      const addStartedEventListeners = () => {
        // eslint-disable-next-line @typescript-eslint/no-use-before-define
        this.events.on('peerconnection', handlePeerConnection);
        // eslint-disable-next-line @typescript-eslint/no-use-before-define
        this.events.on('confirmed', handleConfirmed);
      };
      const removeStartedEventListeners = () => {
        // eslint-disable-next-line @typescript-eslint/no-use-before-define
        this.events.off('peerconnection', handlePeerConnection);
        // eslint-disable-next-line @typescript-eslint/no-use-before-define
        this.events.off('confirmed', handleConfirmed);
      };
      const addEndedEventListeners = () => {
        // eslint-disable-next-line @typescript-eslint/no-use-before-define
        this.events.on('failed', handleEnded);
        // eslint-disable-next-line @typescript-eslint/no-use-before-define
        this.events.on('ended', handleEnded);
      };
      const removeEndedEventListeners = () => {
        // eslint-disable-next-line @typescript-eslint/no-use-before-define
        this.events.off('failed', handleEnded);
        // eslint-disable-next-line @typescript-eslint/no-use-before-define
        this.events.off('ended', handleEnded);
      };
      const handleEnded = (error: EndEvent) => {
        removeStartedEventListeners();
        removeEndedEventListeners();
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        reject(error);
      };

      let savedPeerconnection: RTCPeerConnection | undefined;

      const handlePeerConnection = ({ peerconnection }: { peerconnection: RTCPeerConnection }) => {
        savedPeerconnection = peerconnection;

        const handleTrack = (event: RTCTrackEvent) => {
          this.events.trigger('peerconnection:ontrack', event);
        };

        peerconnection.addEventListener('track', handleTrack);

        this.disposers.add(() => {
          peerconnection.removeEventListener('track', handleTrack);
        });
      };
      const handleConfirmed = () => {
        if (savedPeerconnection !== undefined) {
          this.events.trigger('peerconnection:confirmed', savedPeerconnection);
        }

        removeStartedEventListeners();
        removeEndedEventListeners();
        resolve(savedPeerconnection as unknown as RTCPeerConnection);
      };

      addStartedEventListeners();
      addEndedEventListeners();
    });
  };

  private getSessionEventHandlers() {
    return {
      ...this.events.triggers,
      ended: (event: EndEvent) => {
        this.events.trigger('ended', resolveCallEndEvent(event));
      },
      failed: (event: EndEvent) => {
        this.events.trigger('failed', resolveCallEndEvent(event));
      },
    };
  }

  private subscribeToSessionEvents(rtcSession: RTCSession) {
    const eventHandlers = this.getSessionEventHandlers();

    Object.entries(eventHandlers).forEach(([eventName, handler]) => {
      const sessionJsSipEvent = SESSION_JSSIP_EVENT_NAMES.find((jsSipEvent) => {
        return jsSipEvent === eventName;
      });

      if (sessionJsSipEvent && handler) {
        rtcSession.on(sessionJsSipEvent, handler);
        this.disposers.add(() => {
          rtcSession.off(sessionJsSipEvent, handler);
        });
      }
    });
  }

  private unsubscribeFromSessionEvents() {
    this.disposers.forEach((disposer) => {
      disposer();
    });
    this.disposers.clear();
  }

  private readonly handleEnded = (event: EndEvent) => {
    const { originator } = event;

    if (originator === 'remote') {
      this.events.trigger('ended:fromserver', event);
    }
  };
}
