import findVideoSender from './findVideoSender';

const getSenderByKindTrack = (
  connection: RTCPeerConnection,
  track: MediaStreamTrack,
  isExcludedSender?: (sender: RTCRtpSender) => boolean,
): RTCRtpSender | undefined => {
  const senders = connection.getSenders();

  if (track.kind === 'video') {
    return findVideoSender(
      senders.filter((sender) => {
        return isExcludedSender?.(sender) !== true;
      }),
    );
  }

  return senders.find((sender) => {
    return sender.track?.kind === track.kind;
  });
};

export default getSenderByKindTrack;
