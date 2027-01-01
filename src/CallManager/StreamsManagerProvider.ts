import type { TContentedStreamStateInfo } from '@/ContentedStreamManager';
import type { RemoteStreamsManager } from './RemoteStreamsManager';
import type { TGetRemoteStreams, TStreamsManagerTools } from './types';

const PARTICIPANT_ID_SPECTATOR_MAIN_STREAM = 'default';
const LABEL_PARTICIPANT_CONTENTED_TRACK = 'dual';
const PREFIX_LABEL_SPECTATOR_CONTENTED_TRACK = 'content_';

const getParticipantIdSpectatorContented = (codec: string) => {
  return `${PREFIX_LABEL_SPECTATOR_CONTENTED_TRACK}${codec.toLowerCase()}`;
};

const hasDualTrack = (stream: MediaStream) => {
  return [...stream.getTracks()].some((track) => {
    return track.label.includes(LABEL_PARTICIPANT_CONTENTED_TRACK);
  });
};

export class StreamsManagerProvider {
  private readonly mainRemoteStreamsManager: RemoteStreamsManager;

  private readonly recvRemoteStreamsManager: RemoteStreamsManager;

  public constructor(
    mainRemoteStreamsManager: RemoteStreamsManager,
    recvRemoteStreamsManager: RemoteStreamsManager,
  ) {
    this.mainRemoteStreamsManager = mainRemoteStreamsManager;
    this.recvRemoteStreamsManager = recvRemoteStreamsManager;
  }

  public getActiveStreamsManagerTools({
    isSpectator,
    stateInfo,
  }: {
    isSpectator: boolean;
    stateInfo: TContentedStreamStateInfo;
  }): TStreamsManagerTools {
    return isSpectator
      ? this.getRecvRemoteStreamsManagerTools({ stateInfo })
      : this.getMainRemoteStreamsManagerTools({ stateInfo });
  }

  public getMainRemoteStreamsManagerTools({
    stateInfo,
  }: {
    stateInfo: TContentedStreamStateInfo;
  }): TStreamsManagerTools {
    const manager = this.mainRemoteStreamsManager;
    const getRemoteStreams = (): ReturnType<TGetRemoteStreams> => {
      const streams = manager.getStreams();

      // Находим поток без треков с "dual" в label
      const mainStream = streams.find((stream) => {
        return !hasDualTrack(stream);
      });

      // Метка dual приоритетнее порядка поступления. Для звонков без метки сохраняем выбор по порядку.
      const contentedStream = stateInfo.isAvailable
        ? (streams.find(hasDualTrack) ??
          streams.find((stream) => {
            return stream !== mainStream;
          }))
        : undefined;

      return { mainStream, contentedStream };
    };

    return { manager, getRemoteStreams };
  }

  public getRecvRemoteStreamsManagerTools({
    stateInfo,
  }: {
    stateInfo: TContentedStreamStateInfo;
  }): TStreamsManagerTools {
    const manager = this.recvRemoteStreamsManager;
    const getRemoteStreams = (): ReturnType<TGetRemoteStreams> => {
      const mainStreams = manager.getStreams(PARTICIPANT_ID_SPECTATOR_MAIN_STREAM);

      const mainStream = mainStreams[0];
      const contentedStream = this.getRecvRemoteContentedStream({ stateInfo });

      return { mainStream, contentedStream };
    };

    return { manager, getRemoteStreams };
  }

  private getRecvRemoteContentedStream({
    stateInfo,
  }: {
    stateInfo: TContentedStreamStateInfo;
  }): MediaStream | undefined {
    if (!stateInfo.isAvailable || stateInfo.codec === undefined) {
      return undefined;
    }

    const participantId = getParticipantIdSpectatorContented(stateInfo.codec);
    const streams = this.recvRemoteStreamsManager.getStreams(participantId);

    return streams[0];
  }
}
