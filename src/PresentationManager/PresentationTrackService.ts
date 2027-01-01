import {
  addVideoTrackInTransceiver,
  addVideoTrackInSender,
  hasRecvOnlyTransceiver,
  replaceTrack,
  findSenderByTrack,
} from '@/utils/peerConnection';

import type { TTransceiverOptions } from '@/utils/peerConnection';

class PresentationTrackService {
  // После остановки тот же sender может перейти к камере. Проверяем и сам трек.
  private readonly senders = new Map<RTCRtpSender, MediaStreamTrack>();

  public async addOrReplace(
    connection: RTCPeerConnection,
    videoTrack: MediaStreamVideoTrack,
    options: TTransceiverOptions = {},
  ): Promise<void> {
    const sender = connection.getSenders().find((item) => {
      return this.has(item);
    });

    if (sender) {
      const previousTrack = sender.track;

      try {
        await replaceTrack(sender, videoTrack, options);
      } finally {
        // setParameters может отклониться уже после успешного replaceTrack.
        if (sender.track === videoTrack) {
          this.senders.set(sender, videoTrack);

          if (previousTrack !== videoTrack && previousTrack?.readyState === 'live') {
            previousTrack.stop();
          }
        }
      }

      return;
    }

    if (hasRecvOnlyTransceiver(connection)) {
      await addVideoTrackInSender(connection, videoTrack, options);
    } else {
      await addVideoTrackInTransceiver(connection, videoTrack, options);
    }

    this.markTrack(connection, videoTrack);
  }

  public stop(connection: RTCPeerConnection): void {
    connection.getSenders().forEach((sender) => {
      if (sender.track !== null && this.has(sender)) {
        sender.track.stop();
      }
    });
  }

  public has(sender: RTCRtpSender): boolean {
    return this.senders.get(sender) === sender.track;
  }

  public clear(): void {
    this.senders.clear();
  }

  private markTrack(connection: RTCPeerConnection, videoTrack: MediaStreamVideoTrack): void {
    const sender = findSenderByTrack(connection, videoTrack);

    if (sender !== undefined) {
      this.senders.set(sender, videoTrack);
    }
  }
}

export default PresentationTrackService;
