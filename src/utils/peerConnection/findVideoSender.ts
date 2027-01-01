const findVideoSender = (senders: RTCRtpSender[]): RTCRtpSender | undefined => {
  // Завершённый канал показа можно использовать повторно, пока нет действующей камеры.
  const videoSenders = senders.filter((sender) => {
    return sender.track?.kind === 'video';
  });

  return (
    videoSenders.find((sender) => {
      return sender.track?.readyState === 'live';
    }) ?? videoSenders[0]
  );
};

export default findVideoSender;
