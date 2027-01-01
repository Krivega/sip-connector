import type { RTCSession, UA } from '@krivega/jssip';
import type { TDisconnectCause } from '@/DisconnectCause';
import type { TContentHint } from '@/utils/peerConnection';
import type { Originator } from './events';
import type { TTools } from './RecvSession';
import type { RemoteStreamsManager } from './RemoteStreamsManager';

export type TOnAddedTransceiver = (
  transceiver: RTCRtpTransceiver,
  track: MediaStreamTrack,
) => Promise<void>;
export type TGetUri = (id: string) => string;

type TOptionsExtraHeaders = {
  extraHeaders?: string[];
};

type TParamsAnswerToIncomingCall = {
  mediaStream: MediaStream;
  partName?: string;
  extraHeaders?: TOptionsExtraHeaders['extraHeaders'];
  iceServers?: RTCIceServer[];
  directionVideo?: RTCRtpTransceiverDirection;
  directionAudio?: RTCRtpTransceiverDirection;
  contentHint?: TContentHint;
  degradationPreference?: RTCDegradationPreference;
  sendEncodings?: RTCRtpEncodingParameters[];
  offerToReceiveAudio?: boolean;
  offerToReceiveVideo?: boolean;
  onAddedTransceiver?: TOnAddedTransceiver;
};

export type TParamsCall = TParamsAnswerToIncomingCall & {
  number: string;
};

export type TCustomError = Error & {
  disconnectCause?: TDisconnectCause;
  originator?: `${Originator}`;
  cause?: unknown;
  message: unknown;
  _ws?: unknown;
  socket?: unknown;
  url?: string;
  code?: string;
};

export type TCallConfig = {
  answer?: boolean;
  number?: string;
};

export type TStartCall = (
  ua: UA,
  getUri: TGetUri,
  params: TParamsCall,
) => Promise<RTCPeerConnection>;
export type TCallManagerStartCall = (
  ua: UA | (() => UA),
  getUri: TGetUri,
  params: TParamsCall,
) => Promise<RTCPeerConnection>;
export type TReplaceMediaStream = (
  mediaStream: MediaStream,
  options?: {
    directionVideo?: RTCRtpTransceiverDirection;
    directionAudio?: RTCRtpTransceiverDirection;
    deleteExisting?: boolean;
    addMissing?: boolean;
    forceRenegotiation?: boolean;
    contentHint?: TContentHint;
    degradationPreference?: RTCDegradationPreference;
    sendEncodings?: RTCRtpEncodingParameters[];
    onAddedTransceiver?: TOnAddedTransceiver;
  },
) => Promise<void>;

export type TAnswerToIncomingCall = (
  extractIncomingRTCSession: () => RTCSession,
  params: TParamsAnswerToIncomingCall,
) => Promise<RTCPeerConnection>;

export interface IMCUSession {
  // Свойства (getters)
  readonly connection: RTCPeerConnection | undefined;
  readonly isCallActive: boolean;
  getEstablishedRTCSession: () => RTCSession | undefined;
  getPcConfig: () => { iceServers?: RTCIceServer[] } | undefined;
  // Методы
  startCall: TStartCall;
  endCall: (onByeConfirmed?: () => void) => Promise<void>;
  renegotiate: () => Promise<boolean>;
  answerToIncomingCall: (
    incomingRTCSession: RTCSession,
    params: TParamsAnswerToIncomingCall,
  ) => Promise<RTCPeerConnection>;
  replaceMediaStream: TReplaceMediaStream;
  restartIce: (options?: {
    useUpdate?: boolean;
    extraHeaders?: string[];
    rtcOfferConstraints?: RTCOfferOptions;
    sendEncodings?: RTCRtpEncodingParameters[];
    degradationPreference?: RTCDegradationPreference;
  }) => Promise<boolean>;
  setMinBitrateForSenders: (kinds?: 'audio' | 'video' | 'all') => void;
  restoreBitrateForSenders: (kinds?: 'audio' | 'video' | 'all') => void;
}

export type TRemoteStreams = {
  mainStream?: MediaStream;
  contentedStream?: MediaStream;
};

export type TGetRemoteStreams = () => TRemoteStreams;

export type TStreamsManagerTools = {
  manager: RemoteStreamsManager;
  getRemoteStreams: TGetRemoteStreams;
};

export type TRemoteTracksChangeType = 'added' | 'removed' | 'updated';

export type TCallManagerTools = TTools & {
  isPresentationSender?: (sender: RTCRtpSender) => boolean;
  getSipServerUrl: () => string | undefined;
  waitForSignaling: () => Promise<boolean>;
};
