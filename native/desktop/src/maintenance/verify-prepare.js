(async()=>{
 const app=window.comfyAPI?.app?.app,store=app?.extensionManager.workflow,active=store?.activeWorkflow;
 if(window.__mixcatNativeVerification||!active?.changeTracker||store.isBusy||app.configuringGraph||active.isModified)throw Error('Comfy 工作流未保存或仍在处理，未开始原生验证。');
 const graph=structuredClone(app.rootGraph.serialize());
 const content=value=>{const copy=structuredClone(value);if(copy.extra)delete copy.extra.ds;const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;return JSON.stringify(canonical(copy));};
 if(active.isTemporary&&graph.nodes.length)throw Error('请先保存原生工作流。');
 if(!active.isTemporary){const response=await fetch('/userdata/'+encodeURIComponent(active.path),{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(5000)});if(!response.ok||content(await response.json())!==content(graph))throw Error('原生工作流与保存文件不一致。');}
 window.__mixcatNativeVerification={graph,initialState:structuredClone(active.changeTracker.initialState),modified:active.isModified,path:active.path,subgraphPath:window.__mixcatNativeOriginalContext.subgraphPath,selection:window.__mixcatNativeOriginalContext.selectedNodeIds};
 const loaded=await app.loadGraphData({nodes:[],links:[],groups:[],config:{},extra:{},version:0.4},true,false,active);if(loaded===false)throw Error('原生空图加载失败。');
 const a=LiteGraph.createNode('EmptyImage'),b=LiteGraph.createNode('CreateVideo'),c=LiteGraph.createNode('SaveVideo');for(const[i,node]of[a,b,c].entries()){app.rootGraph.add(node);node.pos=[40+i*340,100];}a.connect(0,b,0);b.connect(0,c,0);
 a.widgets.find(w=>w.name==='width').value=32;a.widgets.find(w=>w.name==='height').value=32;a.widgets.find(w=>w.name==='batch_size').value=24;b.widgets.find(w=>w.name==='fps').value=8;c.widgets.find(w=>w.name==='filename_prefix').value='native-verification';app.rootGraph.change();app.canvas.setDirty(true,true);return{nodes:['EmptyImage','CreateVideo','SaveVideo'],width:32,height:32,frames:24,fps:8};
})()
