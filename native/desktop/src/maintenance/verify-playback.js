(async () => {
  const app = window.comfyAPI.app.app;
  const output = app.rootGraph.nodes.find(node => node.type === 'SaveVideo');
  let video;
  for (let attempt = 0; attempt < 100; attempt++) {
    video = output.videoContainer?.querySelector('video')
      || document.querySelector('[data-node-id="' + output.id + '"] video');
    if (video?.isConnected && video.readyState >= 2) break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  if (!video?.isConnected || video.readyState < 2) {
    const status = {
      mounted: !!output.videoContainer?.isConnected,
      widgets: output.widgets?.map(widget => widget.type),
      outputs: Object.keys(app.nodeOutputs?.[output.id] ?? {}),
      readyState: video?.readyState,
      error: video?.error?.code,
    };
    throw Error('原生视频预览尚未就绪。' + JSON.stringify(status));
  }
  video.muted = true;
  const before = video.currentTime;
  await video.play();
  await new Promise(resolve => setTimeout(resolve, 600));
  return {
    passed: !video.paused && video.currentTime > before + 0.2 && video.videoWidth === 32 && video.videoHeight === 32,
    before, after: video.currentTime, paused: video.paused,
    width: video.videoWidth, height: video.videoHeight, readyState: video.readyState,
  };
})()
