const platform = window.platform;

const formatBytes = (bytes) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};

// Total storage for this site, and below it Object Storage (platform.host.getObjectStorage(),
// documentation/features/object-storage.md). Its size is what the browser reports for the origin
// private file system (navigator.storage.estimate().usageDetails.fileSystem, Chromium) when it
// reports one, else the sum of the objects' sizes the service keeps.
platform.host.registerWidget('memory', (container, api) => {
  const label = document.createElement('div');
  label.className = 'widget-memory-label';
  label.textContent = 'Storage used';
  const value = document.createElement('div');
  value.className = 'widget-memory-value';
  value.textContent = '...';
  const bar = document.createElement('div');
  bar.className = 'widget-memory-bar';
  const barFill = document.createElement('div');
  barFill.className = 'widget-memory-bar-fill';
  bar.appendChild(barFill);
  const sub = document.createElement('div');
  sub.className = 'widget-memory-sub';

  // The Object Storage section mirrors the one above: label, size, then what's stored.
  const objects = document.createElement('div');
  objects.className = 'widget-memory-section';
  objects.dataset.role = 'object-storage';
  objects.hidden = true;
  const objectsLabel = document.createElement('div');
  objectsLabel.className = 'widget-memory-label';
  objectsLabel.textContent = 'Object Storage';
  const objectsValue = document.createElement('div');
  objectsValue.className = 'widget-memory-value';
  const objectsSub = document.createElement('div');
  objectsSub.className = 'widget-memory-sub';
  objects.appendChild(objectsLabel);
  objects.appendChild(objectsValue);
  objects.appendChild(objectsSub);

  container.appendChild(label);
  container.appendChild(value);
  container.appendChild(bar);
  container.appendChild(sub);
  container.appendChild(objects);

  const storage = typeof platform.host.getObjectStorage === 'function' ? platform.host.getObjectStorage() : undefined;
  const hasObjects = !!(storage && storage.isSupported());

  const updateObjects = async () => {
    if (!hasObjects) return;
    const u = await storage.usage();
    const size = typeof u.disk === 'number' ? u.disk : u.bytes;
    objectsValue.textContent = formatBytes(size);
    objectsValue.title = typeof u.disk === 'number'
      ? 'On disk, as the browser reports it'
      : 'Sum of the objects\u2019 sizes';
    // "12 objects in 3 buckets", breaking only between its two halves.
    const count = (n, word) => {
      const span = document.createElement('span');
      span.textContent = `${n.toLocaleString()} ${word}${n !== 1 ? 's' : ''}`;
      return span;
    };
    objectsSub.replaceChildren(count(u.objects, 'object'), ' in ', count(u.buckets, 'bucket'));
    objects.hidden = false;
  };

  const update = async () => {
    if (!navigator.storage || !navigator.storage.estimate) {
      value.textContent = 'unavailable';
      sub.textContent = '';
    } else {
      const { usage = 0, quota = 0 } = await navigator.storage.estimate();
      const pct = quota ? (usage / quota) * 100 : 0;
      value.textContent = formatBytes(usage);
      sub.textContent = `of ${formatBytes(quota)} (${pct.toFixed(1)}%)`;
      barFill.style.width = `${Math.min(100, pct)}%`;
    }
    try { await updateObjects(); } catch (_) { objects.hidden = true; }
  };

  update();
  const interval = setInterval(update, 5000);
  api.onDestroy(() => clearInterval(interval));
}, {
  title: 'Memory',
});
