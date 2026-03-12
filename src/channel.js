const CHANNEL_NAME = 'IndexedFS:invalidation';

let _channel = null;

function getChannel() {
  if (!_channel) _channel = new BroadcastChannel(CHANNEL_NAME);
  return _channel;
}

export function sendInvalidation(id) {
  getChannel().postMessage({ type: 'stale', id });
}

export function onInvalidation(handler) {
  getChannel().addEventListener('message', ({ data }) => {
    if (data?.type === 'stale' && data.id) handler(data.id);
  });
}
