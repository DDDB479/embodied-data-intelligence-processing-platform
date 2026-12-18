(function(){
  const LT=String.fromCharCode(60),GT=String.fromCharCode(62);
  const m=value=>String(value).replaceAll('[',LT).replaceAll(']',GT);
  const extRead=(key,fallback=[])=>{try{return JSON.parse(localStorage.getItem(key)||JSON.stringify(fallback))}catch{return fallback}};
  const extWrite=(key,value)=>localStorage.setItem(key,JSON.stringify(value));
  const CLIENT_CACHE_VERSION='2026-12-14.1';
  try{if(localStorage.getItem('embodiedPlatformCacheVersion')!==CLIENT_CACHE_VERSION){['embodiedDataAssets','embodiedCaptureTasks','qualityRules','datasets','trainingJobs','members','platformSettings','embodiedRuns','embodiedBundles','embodiedQcBatches','embodiedAudit','embodiedEpisodeTags','embodiedIssues','embodiedAnnotations','embodiedAnnotationStandards','embodiedAnnotationGroups','embodiedExceptionReviews','embodiedV6Workflows','embodiedExports','embodiedDatasets','embodiedTrainingJobs','embodiedFeedbackSamples','embodiedNodes','embodiedMembers','embodiedRolePolicies','embodiedAuthMode','embodiedQualityRules','embodiedQualitySettings','embodiedAssetsSeeded'].forEach(key=>localStorage.removeItem(key));localStorage.setItem('embodiedPlatformCacheVersion',CLIENT_CACHE_VERSION)}}catch{}
  const rawFetch=globalThis.fetch.bind(globalThis);
  const BACKGROUND_ROUTES={'/api/qc/run':'quality','/api/assets/lerobot-deep-check':'deep','/api/episodes/preview':'preview','/api/issues/recheck':'recheck','/api/exports/convert':'convert','/api/exports':'delivery','/api/backup':'backup','/api/exports/verify':'verify','/api/provenance/umi-upgrade':'provenance'};
  const JOB_LABELS={upload:'文件上传',quality:'完整质检',deep:'深度校验',preview:'Episode 预览生成',recheck:'问题复检',convert:'格式转换与验证',delivery:'建立交付版本',backup:'完整备份',verify:'独立交付校验',provenance:'UMI 溯源升级'};
  const JOB_STATUSES={queued:'排队中',running:'执行中',paused:'已暂停',succeeded:'执行完成',failed:'失败',interrupted:'重启中断',cancelled:'已删除'};
  const JOB_CATEGORY={upload:'import',quality:'quality',deep:'quality',preview:'import',recheck:'quality',convert:'convert',delivery:'delivery',verify:'delivery',backup:'system',provenance:'quality'};
  let backgroundJobs=[];
  let episodePreviewStates=new Map(),episodePreviewPollTimer=null,episodePreviewOpenAfter=new Set(),episodePreviewExceptionAfter=new Map();
  const activeUploads=new Map();
  let assetPageMeta={total:0,loaded:0,hasMore:false};
  let taskCenterFilter='all';
  let taskCenterQuery='';
  async function refreshBackgroundJobs(){
    if(!authUser)return;
    try{const response=await rawFetch('/api/jobs',{cache:'no-store'});if(!response.ok)return;const data=await response.json();backgroundJobs=data.jobs||[];let button=document.getElementById('backgroundJobsButton');if(!button){button=document.createElement('button');button.id='backgroundJobsButton';button.className='btn';document.getElementById('refreshBtn')?.parentElement?.prepend(button)}button.onclick=()=>navigate('jobs',document.querySelector('.nav button[data-page="jobs"]'));button.textContent=`任务中心 · ${backgroundJobs.filter(job=>['queued','running'].includes(job.status)).length} 进行中`;if(document.getElementById('backgroundJobRows'))renderBackgroundJobRows();if(document.getElementById('taskCenterJobRows'))renderTaskCenterRows()}catch{}
  }
  function syncLocalUploadTask(upload,status=null){
    if(!upload?.id)return;const resolved=status||(upload.status==='paused'?'paused':upload.status==='complete'?'succeeded':'running');
    const task={id:`UP-${upload.id}`,uploadSessionId:upload.id,kind:'upload',payload:{assetId:upload.assetId,name:upload.name,size:upload.size},userId:authUser?.id,userName:authUser?.name||'上传用户',status:resolved,completed:Number(upload.offset||0),total:Number(upload.size||0),progress:upload.size?Number((Number(upload.offset||0)/Number(upload.size)*100).toFixed(1)):0,message:resolved==='paused'?'上传已暂停':resolved==='succeeded'?'上传完成':'正在上传',createdAt:upload.createdAt||new Date().toISOString(),startedAt:upload.createdAt||new Date().toISOString(),finishedAt:resolved==='succeeded'?new Date().toISOString():null};
    const index=backgroundJobs.findIndex(job=>job.id===task.id);if(index>=0)backgroundJobs[index]={...backgroundJobs[index],...task};else backgroundJobs.unshift(task);
    if(document.getElementById('taskCenterJobRows'))renderTaskCenterRows();
  }
  async function controlTask(job,action,button){
    button.disabled=true;const uploadControl=job.kind==='upload'?activeUploads.get(job.uploadSessionId):null;
    try{
      if(job.kind==='upload'&&action==='pause'&&uploadControl){uploadControl.paused=true;syncLocalUploadTask({...job,status:'paused'},'paused')}
      if(job.kind==='upload'&&action==='delete'&&uploadControl){uploadControl.paused=true}
      if(job.kind==='upload'&&action==='resume'&&!uploadControl)throw new Error('页面刷新后本地文件句柄已丢失，请重新选择原文件继续');
      const send=()=>rawFetch(`/api/jobs/${encodeURIComponent(job.id)}${action==='delete'?'':'/'+action}`,{method:action==='delete'?'DELETE':'POST'});let response=await send();
      if(job.kind==='upload'&&['pause','delete'].includes(action))for(let attempt=0;attempt<40&&response.status===409;attempt++){await new Promise(resolve=>setTimeout(resolve,250));response=await send()}
      const data=await response.json();if(!response.ok)throw new Error(data.error||'任务操作失败');
      if(job.kind==='upload'&&uploadControl&&action==='resume'){uploadControl.paused=false;uploadControl.wake?.();uploadControl.wake=null}
      if(job.kind==='upload'&&uploadControl&&action==='delete'){uploadControl.cancelled=true;uploadControl.wake?.();uploadControl.wake=null}
      await refreshBackgroundJobs();showToast(action==='pause'?'任务已暂停':action==='resume'?'任务已继续':'任务已删除');renderTaskCenterRows();
    }catch(error){if(job.kind==='upload'&&action==='pause'&&uploadControl){uploadControl.paused=false;uploadControl.wake?.();uploadControl.wake=null}button.disabled=false;showToast(error.message);throw error}
  }
  function renderBackgroundJobRows(){
    const box=document.getElementById('backgroundJobRows');if(!box)return;
    box.innerHTML=backgroundJobs.length?backgroundJobs.map(job=>`<article class="job-item"><div><b>${escapeHtml(JOB_LABELS[job.kind]||job.kind)}</b><span class="status ${job.status==='failed'?'high':job.status==='succeeded'?'low':'medium'}">${JOB_STATUSES[job.status]||job.status}</span></div><p>${escapeHtml(job.error||job.message||'')}${job.total?` · ${job.completed}/${job.total}`:''}</p><small>${escapeHtml(job.id)} · ${escapeHtml(job.createdAt)}${job.result?.passRate!=null?` · 数据通过率 ${job.result.passRate}% · 问题 ${job.result.issueCount}`:''}</small>${job.result?.backup?`<p>平台备份：${escapeHtml(job.result.backup)} · ${job.result.fileCount} 个文件，已校验${job.result.externalSourceCount?` · ${job.result.externalSourceCount} 个外部分目录未复制`:''}</p>`:''}${['failed','interrupted'].includes(job.status)&&job.userId===authUser.id?`<button class="btn" data-retry-job="${escapeHtml(job.id)}">重新执行</button>`:''}</article>`).join(''):'<div class="empty-inline">暂无后台任务</div>';
    box.querySelectorAll('[data-retry-job]').forEach(button=>button.onclick=async()=>{button.disabled=true;try{const response=await rawFetch('/api/jobs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({retryOf:button.dataset.retryJob})}),data=await response.json();if(!response.ok)throw new Error(data.error);await refreshBackgroundJobs()}catch(error){showToast(error.message);button.disabled=false}});
  }
  async function openBackgroundJobs(){
    let dialog=document.getElementById('backgroundJobsDialog');if(!dialog){dialog=document.createElement('div');dialog.id='backgroundJobsDialog';dialog.className='search-dialog';document.body.appendChild(dialog)}
    dialog.innerHTML='<div class="search-box" style="width:min(780px,calc(100vw - 30px))"><div class="popover-head"><span>后台任务 · 刷新页面后仍可查看</span><button class="close" id="closeBackgroundJobs">×</button></div><div class="jobs-body" id="backgroundJobRows"></div><div class="modal-foot"><button class="btn" id="openTaskCenterFromJobs">打开任务中心</button><button class="btn" id="refreshJobResults">刷新业务结果</button><button class="btn" id="jobHealthDetails">运维诊断</button><button class="btn" id="jobCreateBackup">创建完整备份</button><div id="jobHealthResult" style="font-size:12px;line-height:1.8"></div></div></div>';
    document.getElementById('jobCreateBackup').hidden=!can('平台设置');document.getElementById('jobCreateBackup').onclick=async event=>{const button=event.currentTarget;button.disabled=true;try{const response=await rawFetch('/api/jobs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({kind:'backup',payload:{}})}),data=await response.json();if(!response.ok)throw new Error(data.error);await refreshBackgroundJobs();showToast('完整备份已进入后台，完成后显示校验结果')}catch(error){showToast(error.message)}finally{button.disabled=false}};
    document.getElementById('jobHealthDetails').hidden=!can('平台设置');document.getElementById('jobHealthDetails').onclick=async()=>{const response=await rawFetch('/api/health/details'),data=await response.json();document.getElementById('jobHealthResult').textContent=response.ok?`数据库：${data.database} · 认证：${data.authentication} · 原始文件目录：${data.storage} · Python：${data.python} · 视频解码器：${data.mediaDecoder} · 可选插件：${data.optionalPlugin}`:data.error};
    dialog.classList.add('show');document.getElementById('closeBackgroundJobs').onclick=()=>dialog.classList.remove('show');document.getElementById('refreshJobResults').onclick=async()=>{await syncServerState();showToast('业务结果已从服务端刷新')};const taskCenterLink=document.getElementById('openTaskCenterFromJobs');if(taskCenterLink)taskCenterLink.onclick=()=>{dialog.classList.remove('show');navigate('jobs',document.querySelector('.nav button[data-page="jobs"]'))};await refreshBackgroundJobs();renderBackgroundJobRows();
  }
  function taskJobCategory(job){return JOB_CATEGORY[job.kind]||'system'}
  function taskJobTitle(job){const target=job.payload?.bundleId||job.payload?.batchId||job.payload?.dataset||job.payload?.name||job.payload?.assetId||(job.payload?.assetIds?.length?`${job.payload.assetIds.length} 个资产`:'平台操作');return `${JOB_LABELS[job.kind]||job.kind} · ${target}`}
  function taskTime(value){return value?new Date(value).toLocaleString('zh-CN',{hour12:false}):'--'}
  function taskDuration(job){const start=Date.parse(job.startedAt||job.createdAt),end=Date.parse(job.finishedAt||'');if(!Number.isFinite(start)||!Number.isFinite(end))return job.status==='running'?'进行中':'--';const seconds=Math.max(0,Math.round((end-start)/1000));return seconds<60?`${seconds}s`:`${Math.floor(seconds/60)}m ${seconds%60}s`}
  const pipelinePercent=(done,total)=>total>0?Math.max(0,Math.min(100,Math.round(done/total*100))):0;
  function pipelineStage(done,total,applicable=true){return {done:Number(done||0),total:Number(total||0),applicable,percent:applicable?pipelinePercent(done,total):0}}
  function pipelineFromFiles(files,bundleIds,groups,exportsList){
    const episodes=files.filter(isLogicalEpisodeAsset),approvedEpisodes=episodes.filter(asset=>annotationGroupApproved(asset,groups)).length,relatedExports=exportsList.filter(job=>bundleIds.has(job.batchId)||(job.batchIds||[]).some(id=>bundleIds.has(id))),formats=new Set(relatedExports.flatMap(job=>Object.entries(job.conversions||{}).filter(([,output])=>output?.ok===true&&output?.independentVerification?.ok===true).map(([format])=>format)));
    const upload=pipelineStage(files.filter(asset=>asset.serverFile).length,files.length),clean=pipelineStage(files.filter(asset=>asset.serverFile&&asset.serverFile.contentCheck?.valid!==false&&asset.serverFile.deepCheck?.status!=='invalid').length,files.length),quality=pipelineStage(files.filter(asset=>asset.lastQcAt&&asset.inspection?.production?.sha256===asset.serverFile?.sha256&&!asset.inspection.production.error).length,files.length),annotation=pipelineStage(approvedEpisodes,episodes.length,episodes.length>0),convert=pipelineStage(formats.size,3,files.length>0);
    const stages=[upload,clean,quality,convert,...(annotation.applicable?[annotation]:[])],overall=Math.round(stages.reduce((sum,stage)=>sum+stage.percent,0)/Math.max(1,stages.length));
    return {upload,clean,quality,annotation,convert,overall};
  }
  function pipelineProgressRows(){
    const assets=getAssets(),storedBundles=extRead('embodiedBundles',[]),storedMap=new Map(storedBundles.map(item=>[item.id,item])),bundleMap=new Map(),exportsList=extRead('embodiedExports',[]),groups=extRead('embodiedAnnotationGroups',[]).length?extRead('embodiedAnnotationGroups',[]):annotationGroupsLocal(),taskList=readStore(storageKey.tasks,[]),claimed=new Set();
    assets.filter(asset=>asset.bundleId).forEach(asset=>{if(!bundleMap.has(asset.bundleId))bundleMap.set(asset.bundleId,{id:asset.bundleId,name:asset.bundleName||asset.bundleId,type:asset.type,preset:asset.bundlePreset||'',files:[]});bundleMap.get(asset.bundleId).files.push(asset)});
    [...storedMap.values()].forEach(bundle=>{if(!bundleMap.has(bundle.id))bundleMap.set(bundle.id,{id:bundle.id,name:bundle.name||bundle.id,type:bundle.type||'',preset:bundle.preset||'',files:[]})});
    const taskRows=taskList.map(task=>{const files=assets.filter(asset=>asset.taskId===task.id),bundleIds=new Set(files.map(asset=>asset.bundleId).filter(Boolean));bundleIds.forEach(id=>claimed.add(id));return {id:task.id,kind:'task',name:task.name||task.id,detail:`${task.type||''} · 目标 ${Number(task.targetCount||0)} · 已上传 ${files.filter(asset=>asset.serverFile).length}/${files.length}`,status:task.status||'待启动',page:'tasks',...pipelineFromFiles(files,bundleIds,groups,exportsList)}});
    const bundleRows=[...bundleMap.values()].filter(bundle=>!claimed.has(bundle.id)).map(bundle=>{const stored=storedMap.get(bundle.id)||{},bundleIds=new Set([bundle.id]);return {id:bundle.id,kind:'bundle',name:bundle.name,detail:`${bundle.type||''} · ${bundle.preset||'兼容预设'} · ${bundle.files.length} 个文件`,status:stored.status||(bundle.files.every(asset=>asset.serverFile)?'处理中':'上传中'),page:'intake',...pipelineFromFiles(bundle.files,bundleIds,groups,exportsList)}});
    return [...taskRows,...bundleRows];
  }
  function filteredPipelineRows(){const query=taskCenterQuery.trim().toLowerCase();if(['failed','active'].includes(taskCenterFilter))return [];return pipelineProgressRows().filter(row=>(taskCenterFilter==='all'||['import','quality','annotation','convert'].includes(taskCenterFilter))&&(!query||`${row.name} ${row.detail} ${row.status}`.toLowerCase().includes(query)))}
  function pipelineProgressCell(stage,label){if(!stage.applicable)return `<span class="pipeline-na">不适用</span>`;return `<div class="pipeline-progress" title="${escapeHtml(label)} ${stage.done}/${stage.total}"><div><i style="width:${stage.percent}%"></i></div><small>${stage.done}/${stage.total}</small></div>`}
  function taskCenterPipelineRowsHtml(){const rows=filteredPipelineRows();return rows.length?rows.map(row=>{const remove=row.kind==='task'&&can('采集任务')?`<button class="btn danger" data-task-delete="${escapeHtml(row.id)}" data-task-name="${escapeHtml(row.name)}">删除</button>`:'';return `<tr><td><b>${escapeHtml(row.name)}</b><br><small>${escapeHtml(row.detail)}</small></td><td>${pipelineProgressCell(row.upload,'上传')}</td><td>${pipelineProgressCell(row.clean,'清洗')}</td><td>${pipelineProgressCell(row.quality,'质检')}</td><td>${pipelineProgressCell(row.annotation,'标注')}</td><td>${pipelineProgressCell(row.convert,'转换')}</td><td><div class="pipeline-overall"><b>${row.overall}%</b>${statusBadge(row.status)}</div></td><td><div class="row-actions"><button class="btn" data-task-page="${escapeHtml(row.page)}">查看</button>${remove}</div></td></tr>`}).join(''):'<tr><td colspan="8"><div class="empty-inline">当前筛选条件下没有全流程任务</div></td></tr>'}
  function taskCenterBusinessRows(){
    const importRows=extRead('embodiedBundles',[]).slice(0,8).map(bundle=>({category:'import',label:'数据接入',name:bundle.name||bundle.id,status:bundle.status||'待接入',detail:`${Number(bundle.assetCount||0)} 个文件 · ${Number(bundle.episodeCount||0)} 个 Episode`,updatedAt:bundle.acceptedAt||bundle.submittedAt||bundle.createdAt||'',page:'intake'}));
    const annotationRows=annotationGroupsLocal().filter(group=>['待标注','标注中','待审核','已驳回'].includes(group.status)).slice(0,12).map(group=>({category:'annotation',label:'标注与审核',name:group.name,status:group.status,detail:`${group.episodeCount} 个 Episode · ${group.primarySignal?.label||(group.instruction?'标准已填写':'待填写标准')}`,updatedAt:group.updatedAt||group.reviewedAt||'',page:'annotation',groupKey:group.key}));
    const deliveryRows=extRead('embodiedExports',[]).slice(0,8).map(job=>({category:'delivery',label:'交付版本',name:job.batchName||job.name||job.id,status:job.status||'清单就绪',detail:`${Number(job.episodeCount||0)} 条数据 · ${Number(job.fileCount||job.assetCount||0)} 个文件`,updatedAt:job.createdAt||'',page:'exports'}));
    return [...importRows,...annotationRows,...deliveryRows];
  }
  function filteredTaskJobs(){const query=taskCenterQuery.trim().toLowerCase();return backgroundJobs.filter(job=>{const category=taskJobCategory(job),matchFilter=taskCenterFilter==='all'||(taskCenterFilter==='failed'?['failed','interrupted'].includes(job.status):taskCenterFilter==='active'?['queued','running','paused'].includes(job.status):category===taskCenterFilter);return matchFilter&&(!query||`${taskJobTitle(job)} ${job.id} ${job.userName||''}`.toLowerCase().includes(query))})}
  function taskCenterJobRowsHtml(){
    const jobs=filteredTaskJobs();return jobs.length?jobs.map(job=>{const progress=job.total?`${Number(job.completed||0)}/${Number(job.total)}`:`${Math.max(0,Math.min(100,Number(job.progress||0)))}%`,retry=['failed','interrupted'].includes(job.status)?`<button class="btn" data-job-retry="${escapeHtml(job.id)}">重试</button>`:'';return `<tr><td><span class="task-kind ${escapeHtml(taskJobCategory(job))}">${escapeHtml(JOB_LABELS[job.kind]||job.kind)}</span></td><td><b>${escapeHtml(taskJobTitle(job))}</b><br><small>${escapeHtml(job.error||job.message||'')}</small></td><td>${statusBadge(JOB_STATUSES[job.status]||job.status)}</td><td>${escapeHtml(progress)}</td><td>${escapeHtml(taskTime(job.createdAt))}</td><td>${escapeHtml(taskDuration(job))}</td><td><div class="row-actions"><button class="btn" data-job-detail="${escapeHtml(job.id)}">查看</button>${retry}</div></td></tr>`}).join(''):'<tr><td colspan="7"><div class="empty-inline">当前筛选条件下没有后台任务</div></td></tr>';
  }
  function taskCenterBusinessRowsHtml(){
    const query=taskCenterQuery.trim().toLowerCase(),rows=taskCenterFilter==='active'?[]:taskCenterBusinessRows().filter(row=>{const matchFilter=taskCenterFilter==='all'||taskCenterFilter===row.category;return matchFilter&&(!query||`${row.label} ${row.name} ${row.status} ${row.detail}`.toLowerCase().includes(query))});
    const html=rows.map(row=>{const groupAttr=row.groupKey?' data-task-group="'+escapeHtml(row.groupKey)+'"':'';return `<tr><td><span class="task-kind ${escapeHtml(row.category)}">${escapeHtml(row.label)}</span></td><td><b>${escapeHtml(row.name)}</b><br><small>${escapeHtml(row.detail)}</small></td><td>${statusBadge(row.status)}</td><td>${escapeHtml(taskTime(row.updatedAt))}</td><td><button class="btn" data-task-page="${escapeHtml(row.page)}"${groupAttr}>前往处理</button></td></tr>`}).join('');
    return html||'<tr><td colspan="5"><div class="empty-inline">当前筛选条件下没有业务待办</div></td></tr>';
  }
  function taskCenterKpisHtml(){
    const running=backgroundJobs.filter(job=>job.status==='running').length,queued=backgroundJobs.filter(job=>job.status==='queued').length,failed=backgroundJobs.filter(job=>['failed','interrupted'].includes(job.status)).length,pipeline=pipelineProgressRows().length,business=taskCenterBusinessRows().length;
    return `<div class="ext-kpis" id="taskCenterKpis"><button type="button" class="ext-kpi kpi-filter${taskCenterFilter==='all'?' active':''}" data-task-kpi-filter="all"><span>全流程对象</span><b>${pipeline}</b><small>生产任务与数据包 · 点击查看全部</small></button><button type="button" class="ext-kpi kpi-filter${taskCenterFilter==='active'?' active':''}" data-task-kpi-filter="active"><span>执行中 / 排队</span><b>${running} / ${queued}</b><small>后台任务队列 · 点击筛选</small></button><button type="button" class="ext-kpi kpi-filter${taskCenterFilter==='failed'?' active':''}" data-task-kpi-filter="failed"><span>失败 / 中断</span><b class="${failed?'danger':''}">${failed}</b><small>可在操作列重试 · 点击筛选</small></button><div class="ext-kpi"><span>业务待办 / 完成</span><b>${business} / ${backgroundJobs.filter(job=>job.status==='succeeded').length}</b><small>待办与成功后台任务</small></div></div>`;
  }
  function jobsTemplate(){
    const options=[['all','全部环节'],['active','执行中 / 排队'],['import','数据接入'],['quality','质检'],['annotation','标注与审核'],['convert','格式转换'],['delivery','交付'],['failed','失败 / 中断']];
    return `${taskCenterKpisHtml()}<section class="panel task-center-panel"><div class="panel-head"><div><div class="panel-title">任务全流程进度</div><div class="panel-sub">每个采集任务或数据包的上传、清洗、质检、标注和转换完成度</div></div><div class="row-actions"><button class="btn" id="taskCenterRefresh"><i data-lucide="refresh-cw"></i>刷新任务</button></div></div><div class="table-toolbar"><div class="search"><i data-lucide="search"></i><input id="taskCenterSearch" value="${escapeHtml(taskCenterQuery)}" placeholder="搜索任务、批次或负责人" /></div><select class="filter-select" id="taskCenterFilter">${options.map(([value,label])=>`<option value="${value}"${taskCenterFilter===value?' selected':''}>${label}</option>`).join('')}</select></div><div class="table-scroll"><table class="module-table pipeline-table"><thead><tr><th>任务 / 数据包</th><th>上传</th><th>清洗</th><th>质检</th><th>标注</th><th>转换</th><th>总进度</th><th>操作</th></tr></thead><tbody id="taskCenterPipelineRows">${taskCenterPipelineRowsHtml()}</tbody></table></div></section><section class="panel task-center-panel" style="margin-top:16px"><div class="panel-head"><div><div class="panel-title">后台执行任务</div><div class="panel-sub">导入、质检、标注、转换和交付记录集中查看；失败任务可重试</div></div></div><div class="table-scroll"><table class="module-table"><thead><tr><th>环节</th><th>任务</th><th>状态</th><th>进度</th><th>创建时间</th><th>耗时</th><th>操作</th></tr></thead><tbody id="taskCenterJobRows">${taskCenterJobRowsHtml()}</tbody></table></div></section><section class="panel task-center-panel" style="margin-top:16px"><div class="panel-head"><div><div class="panel-title">业务待办</div><div class="panel-sub">只展示需要进入下一环节的对象，不复制后台任务执行记录</div></div></div><div class="table-scroll"><table class="module-table"><thead><tr><th>环节</th><th>对象</th><th>状态</th><th>更新时间</th><th>操作</th></tr></thead><tbody id="taskCenterBusinessRows">${taskCenterBusinessRowsHtml()}</tbody></table></div></section>`;
  }
  function openTaskCenterDialog(job,mode='detail'){
    if(!job)return;let dialog=document.getElementById('taskCenterDialog');if(!dialog){dialog=document.createElement('div');dialog.id='taskCenterDialog';dialog.className='search-dialog';document.body.appendChild(dialog)}
    const events=[{at:job.createdAt,title:'任务创建',detail:`${JOB_LABELS[job.kind]||job.kind} · ${job.userName||'--'}`},{at:job.startedAt,title:'开始执行',detail:job.message||'任务开始处理'},{at:job.finishedAt,title:['failed','interrupted'].includes(job.status)?'执行失败':'执行完成',detail:job.error||job.message||''}].filter(item=>item.at);
    const payload=JSON.stringify(job.payload||{},null,2),result=JSON.stringify(job.result||{},null,2);
    dialog.innerHTML=`<div class="search-box task-detail-box"><div class="popover-head"><div><span>${mode==='log'?'执行日志':'任务详情'} · ${escapeHtml(job.id)}</span><small>${escapeHtml(taskJobTitle(job))}</small></div><button class="close" data-close-task-dialog aria-label="关闭">×</button></div><div class="task-detail-content"><div class="exception-summary"><div><span>状态</span><b>${escapeHtml(JOB_STATUSES[job.status]||job.status)}</b></div><div><span>环节</span><b>${escapeHtml(JOB_LABELS[job.kind]||job.kind)}</b></div><div><span>耗时</span><b>${escapeHtml(taskDuration(job))}</b></div><div><span>进度</span><b>${job.total?`${job.completed||0}/${job.total}`:`${job.progress||0}%`}</b></div></div><h3>执行时间线</h3><div class="task-timeline">${events.map(item=>`<div><i></i><span><b>${escapeHtml(item.title)}</b><small>${escapeHtml(taskTime(item.at))}</small><p>${escapeHtml(item.detail||'')}</p></span></div>`).join('')}</div><details class="annotation-episodes" open><summary><span>请求参数</span></summary><pre class="task-json">${escapeHtml(payload)}</pre></details><details class="annotation-episodes"><summary><span>执行结果</span></summary><pre class="task-json">${escapeHtml(result)}</pre></details></div><div class="modal-foot"><button class="btn" data-close-task-dialog>关闭</button>${['failed','interrupted'].includes(job.status)?`<button class="btn primary" data-task-dialog-retry="${escapeHtml(job.id)}">重新执行</button>`:''}</div></div>`;
    dialog.classList.add('show');lucide.createIcons();
    const close=()=>dialog.classList.remove('show');dialog.onclick=event=>{if(event.target===dialog)close()};dialog.querySelectorAll('[data-close-task-dialog]').forEach(button=>button.onclick=close);
    const retry=dialog.querySelector('[data-task-dialog-retry]');if(retry)retry.onclick=async()=>{retry.disabled=true;try{const response=await rawFetch('/api/jobs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({retryOf:job.id})}),data=await response.json();if(!response.ok)throw new Error(data.error||'任务重试失败');close();await refreshBackgroundJobs();showToast('任务已重新进入队列')}catch(error){retry.disabled=false;showToast(error.message)}};
  }
  function bindTaskCenterRows(){
    document.querySelectorAll('[data-task-kpi-filter]').forEach(button=>button.onclick=()=>{taskCenterFilter=button.dataset.taskKpiFilter;const filter=document.getElementById('taskCenterFilter');if(filter)filter.value=taskCenterFilter;renderTaskCenterRows()});
    document.querySelectorAll('[data-job-detail],[data-job-log]').forEach(button=>button.onclick=()=>{const job=backgroundJobs.find(item=>item.id===(button.dataset.jobDetail||button.dataset.jobLog));openTaskCenterDialog(job,button.dataset.jobLog?'log':'detail')});
    document.querySelectorAll('[data-job-detail]').forEach(button=>{const job=backgroundJobs.find(item=>item.id===button.dataset.jobDetail),actions=button.parentElement;if(!job||!actions)return;const add=(action,label,disabled=false,title='')=>{const control=document.createElement('button');control.className=`btn${action==='delete'?' danger':''}`;control.textContent=label;control.disabled=disabled;control.title=title||label;control.onclick=()=>controlTask(job,action,control).catch(()=>{});actions.appendChild(control)};if(['queued','running','paused'].includes(job.status)){const canResume=job.status!=='paused'||job.kind!=='upload'||activeUploads.has(job.uploadSessionId);add(job.status==='paused'?'resume':'pause',job.status==='paused'?'继续':'暂停',job.status==='running'&&job.kind!=='upload'||!canResume,job.status==='running'&&job.kind!=='upload'?'运行中任务不能安全暂停，请等待当前处理结束':!canResume?'页面刷新后需重新选择原文件继续':'')}add('delete','删除',job.status==='running'&&job.kind!=='upload','运行中的后台任务不能直接删除')});
    document.querySelectorAll('[data-job-retry]').forEach(button=>button.onclick=async()=>{button.disabled=true;try{const response=await rawFetch('/api/jobs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({retryOf:button.dataset.jobRetry})}),data=await response.json();if(!response.ok)throw new Error(data.error||'任务重试失败');await refreshBackgroundJobs();renderTaskCenterRows();showToast('任务已重新进入队列')}catch(error){button.disabled=false;showToast(error.message)}});
    document.querySelectorAll('[data-task-delete]').forEach(button=>button.onclick=async event=>{event.stopPropagation();const name=button.dataset.taskName||button.dataset.taskDelete;if(!confirm(`删除采集任务“${name}”？此操作只删除任务记录，已关联资产的任务会被服务端拒绝。`))return;button.disabled=true;try{const response=await rawFetch(`/api/tasks/${encodeURIComponent(button.dataset.taskDelete)}`,{method:'DELETE'}),data=await response.json();if(!response.ok)throw new Error(data.error||'任务删除失败');writeStore(storageKey.tasks,data.tasks||[]);renderTaskCenterRows();showToast(`已删除采集任务：${name}`)}catch(error){button.disabled=false;showToast(error.message)}});
    document.querySelectorAll('[data-task-page]').forEach(button=>button.onclick=()=>{if(button.dataset.taskGroup)activeAnnotationGroupKey=button.dataset.taskGroup;navigate(button.dataset.taskPage,document.querySelector(`.nav button[data-page="${button.dataset.taskPage}"]`))});
  }
  function renderTaskCenterRows(){const pipeline=document.getElementById('taskCenterPipelineRows'),jobs=document.getElementById('taskCenterJobRows'),business=document.getElementById('taskCenterBusinessRows'),kpis=document.getElementById('taskCenterKpis');if(pipeline)pipeline.innerHTML=taskCenterPipelineRowsHtml();if(jobs)jobs.innerHTML=taskCenterJobRowsHtml();if(business)business.innerHTML=taskCenterBusinessRowsHtml();if(kpis)kpis.outerHTML=taskCenterKpisHtml();bindTaskCenterRows()}
  async function bindJobs(){
    const filter=document.getElementById('taskCenterFilter');if(filter)filter.onchange=()=>{taskCenterFilter=filter.value;renderTaskCenterRows()};
    const search=document.getElementById('taskCenterSearch');if(search){let timer=null;search.oninput=()=>{taskCenterQuery=search.value;if(timer)clearTimeout(timer);timer=setTimeout(renderTaskCenterRows,200)}}
    const refresh=document.getElementById('taskCenterRefresh');if(refresh)refresh.onclick=async()=>{refresh.disabled=true;try{await refreshBackgroundJobs();renderTaskCenterRows();showToast('任务状态已刷新')}finally{refresh.disabled=false}};
    bindTaskCenterRows();await refreshBackgroundJobs();renderTaskCenterRows();
  }
  async function backgroundRequest(kind,payload){
    const response=await rawFetch('/api/jobs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({kind,payload})});
    if(!response.ok)return response;
    const submitted=await response.json();showToast(`${JOB_LABELS[kind]}已进入后台，可继续其他操作`);await refreshBackgroundJobs();
    for(;;){
      await new Promise(resolve=>setTimeout(resolve,1200));
      const status=await rawFetch('/api/jobs',{cache:'no-store'});
      if(!status.ok)return status;
      backgroundJobs=(await status.json()).jobs||[];
      const job=backgroundJobs.find(item=>item.id===submitted.job.id);
      if(!job)throw new Error('后台任务不可见，请重新登录后查看');
      if(document.getElementById('backgroundJobRows'))renderBackgroundJobRows();
      if(['failed','interrupted'].includes(job.status))return new Response(JSON.stringify({ok:false,error:job.error}),{status:409,headers:{'Content-Type':'application/json'}});
      if(job.status==='succeeded'){
        const stateResponse=await rawFetch('/api/state',{cache:'no-store'});if(!stateResponse.ok)return stateResponse;const state=await stateResponse.json(),result=job.result||{};
        await refreshBackgroundJobs();
        return new Response(JSON.stringify({...state,...result,ok:true,batch:state.qcBatches?.find(item=>item.id===result.batchId),job:state.exports?.find(item=>item.id===result.exportId),backup:result.backup,verification:result.verification}),{status:200,headers:{'Content-Type':'application/json'}});
      }
    }
  }
  function localSha256(buffer){
    const constants=[0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
    const input=new Uint8Array(buffer),padded=new Uint8Array(Math.ceil((input.length+9)/64)*64);padded.set(input);padded[input.length]=128;const view=new DataView(padded.buffer);view.setUint32(padded.length-8,Math.floor(input.length/0x20000000));view.setUint32(padded.length-4,(input.length*8)>>>0);
    const hash=[0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19],rotate=(value,bits)=>(value>>>bits)|(value<<(32-bits)),words=new Uint32Array(64);
    for(let offset=0;offset<padded.length;offset+=64){for(let i=0;i<16;i++)words[i]=view.getUint32(offset+i*4);for(let i=16;i<64;i++){const x=words[i-15],y=words[i-2];words[i]=(words[i-16]+(rotate(x,7)^rotate(x,18)^(x>>>3))+words[i-7]+(rotate(y,17)^rotate(y,19)^(y>>>10)))>>>0}let [a,b,c,d,e,f,g,h]=hash;for(let i=0;i<64;i++){const t1=(h+(rotate(e,6)^rotate(e,11)^rotate(e,25))+((e&f)^(~e&g))+constants[i]+words[i])>>>0,t2=((rotate(a,2)^rotate(a,13)^rotate(a,22))+((a&b)^(a&c)^(b&c)))>>>0;h=g;g=f;f=e;e=(d+t1)>>>0;d=c;c=b;b=a;a=(t1+t2)>>>0}for(const [i,value] of [a,b,c,d,e,f,g,h].entries())hash[i]=(hash[i]+value)>>>0}
    return hash.map(value=>value.toString(16).padStart(8,'0')).join('');
  }
  async function fileDigest(blob){const bytes=await blob.arrayBuffer();if(!crypto.subtle)return localSha256(bytes);return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(value=>value.toString(16).padStart(2,'0')).join('')}
  function uploadIdentity(){return [...crypto.getRandomValues(new Uint8Array(16))].map(value=>value.toString(16).padStart(2,'0')).join('')}
  function uploadKey(file){return localSha256(new TextEncoder().encode(`${file.webkitRelativePath||file.name}|${file.size}|${file.lastModified}`))}
  function importFileFingerprint(files){const metadata=files.map(file=>`${file.webkitRelativePath||file.name}\0${file.size}\0${file.lastModified||0}`).join('\n');return localSha256(new TextEncoder().encode(metadata))}
  function importAssetIds(bundleId,count){return Array.from({length:count},(_,index)=>`AST-${localSha256(new TextEncoder().encode(`${bundleId}|${index}`)).slice(0,40)}`)}

  async function verifyResumeSamples(file,upload){
    const count=upload.chunks.length;if(!count)return;
    const indexes=count<=8?Array.from({length:count},(_,index)=>index):[...new Set([0,count-1,Math.floor(count/3),Math.floor(count*2/3)])];
    for(const index of indexes){
      const digest=await fileDigest(file.slice(index*upload.chunkSize,Math.min((index+1)*upload.chunkSize,file.size)));
      if(digest!==upload.chunks[index])throw new Error('已选文件与续传内容不同，请使用原文件或建立新批次');
    }
  }
  async function resumableUpload(file,metadata,onProgress=()=>{},options={}){
    let upload=options.session||null;
    if(!upload){
      let created;
      if(metadata.__registered){created={asset:metadata}}
      else{const payload={...metadata,size:file.size};delete payload.__registered;const saved=await rawFetch('/api/assets',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});created=await saved.json();if(!saved.ok)throw new Error(created.error)}
      const response=await rawFetch('/api/uploads',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({assetId:metadata.id,name:file.name,size:file.size,key:uploadKey(file)})}),data=await response.json();if(!response.ok)throw new Error(data.error);
      upload=data.upload;
    }
    const control={paused:false,cancelled:false,wake:null};activeUploads.set(upload.id,control);syncLocalUploadTask(upload);
    if(upload.status==='paused'){const resumed=await rawFetch(`/api/jobs/UP-${upload.id}/resume`,{method:'POST'}),resumeData=await resumed.json();if(!resumed.ok)throw new Error(resumeData.error||'恢复上传任务失败');upload.status='uploading'}
    const waitIfPaused=async()=>{if(control.cancelled)throw new Error('上传任务已删除');while(control.paused&&!control.cancelled)await new Promise(resolve=>{control.wake=resolve});if(control.cancelled)throw new Error('上传任务已删除')};
    try{
    await verifyResumeSamples(file,upload);onProgress({file,offset:upload.offset,size:file.size});syncLocalUploadTask(upload);
    while(upload.offset<file.size){
      await waitIfPaused();
      const offset=upload.offset,chunk=file.slice(offset,Math.min(offset+upload.chunkSize,file.size));let uploaded;
      for(let attempt=0;attempt<3;attempt++){
        await waitIfPaused();
        try{const part=await rawFetch(`/api/uploads/${upload.id}`,{method:'PATCH',headers:{'Upload-Offset':String(offset),'Content-Type':'application/octet-stream'},body:chunk});uploaded=await part.json();if(!part.ok)throw new Error(uploaded.error);break}catch(error){if(attempt===2)throw error;const check=await rawFetch(`/api/uploads/${upload.id}`);if(check.ok){const current=(await check.json()).upload;if(current.offset===offset+chunk.size){uploaded={upload:current};break}if(current.offset<offset){upload=current;uploaded={upload:current};break}if(current.offset!==offset)throw new Error('上传偏移冲突，请重新选择文件夹续传')}}
      }
      upload=uploaded.upload;onProgress({file,offset:upload.offset,size:file.size});syncLocalUploadTask(upload);
    }
    await waitIfPaused();
    if(options.deferComplete){syncLocalUploadTask(upload);return{deferred:true,session:upload};}
    const completed=await rawFetch(`/api/uploads/${upload.id}/complete`,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}),result=await completed.json();if(!completed.ok)throw new Error(result.error);syncLocalUploadTask({...upload,status:'complete'},'succeeded');return result.asset;
    }finally{activeUploads.delete(upload.id)}
  }
  let authUser=null,authRefreshPending=false,authRetryTimer=null;
  const PAGE_ACCESS={overview:[],intake:['资产查看','资产上传','资产管理'],workflow:[],assets:['资产查看','资产上传','资产管理'],quality:['规则管理','运行质检','资产查看'],qc:['运行质检','资产管理'],issues:['问题查看','问题处置'],datasets:['数据集查看','数据集发布','训练调度'],training:['训练调度','数据集查看','失败样本回流'],episodes:['资产查看','标注查看','标注编辑','标注审核'],annotation:['标注查看','标注编辑','标注审核'],jobs:[],exports:['数据集发布'],tasks:['采集任务'],nodes:['节点管理'],users:['成员管理'],audit:['成员管理','平台设置']};
  const can=(...required)=>authUser?.role==='数据治理负责人'||required.some(permission=>(authUser?.permissions||[]).includes(permission));
  function applyAccessUi(){if(!authUser)return;document.querySelectorAll('.nav button[data-page]').forEach(button=>{const required=PAGE_ACCESS[button.dataset.page]||[];button.hidden=required.length&&!can(...required)});const create=document.getElementById('createBtn');if(create)create.hidden=!can('采集任务');const scope=document.getElementById('accessScope');if(scope)scope.textContent=`${authUser.role} · ${authUser.domain}`}
  function applyAuthUser(user){authUser=user||null;const box=document.querySelector('.user');if(!box||!user)return;const avatar=box.querySelector('.avatar'),name=box.querySelector('b'),role=box.querySelector('small');if(avatar)avatar.textContent=(user.name||'用户').slice(0,1);if(name)name.textContent=user.name;if(role)role.textContent=`${user.role} · ${user.domain}`;if(!document.getElementById('securityBtn'))box.insertAdjacentHTML('beforeend',m('[button class="auth-logout" id="securityBtn" title="账号安全"][i data-lucide="shield-check"][/i][/button][button class="auth-logout" id="logoutBtn" title="退出登录"][i data-lucide="log-out"][/i][/button]'));document.getElementById('securityBtn').onclick=openSecurity;document.getElementById('logoutBtn').onclick=logout;applyAccessUi();lucide.createIcons()}
  function openSecurity(){const dialog=document.getElementById('securityDialog');if(!dialog)return;document.getElementById('securityIdentity').textContent=`${authUser.name} · ${authUser.email} · ${authUser.role} · ${authUser.domain}`;['currentPassword','newPassword','confirmPassword'].forEach(id=>document.getElementById(id).value='');const error=document.getElementById('securityError');error.textContent='';error.hidden=true;dialog.classList.add('show');document.getElementById('currentPassword').focus()}
  async function changePassword(event){event.preventDefault();const currentPassword=document.getElementById('currentPassword').value,newPassword=document.getElementById('newPassword').value,confirmPassword=document.getElementById('confirmPassword').value,error=document.getElementById('securityError'),button=event.currentTarget.querySelector('button[type="submit"]');if(newPassword!==confirmPassword){error.textContent='两次输入的新密码不一致';error.hidden=false;return}button.disabled=true;error.hidden=true;try{const response=await fetch('/api/auth/password',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({currentPassword,newPassword})}),data=await response.json();if(!response.ok)throw new Error(data.error||'密码修改失败');document.getElementById('securityDialog').classList.remove('show');showToast('密码已更新，其他登录会话已失效')}catch(cause){error.textContent=cause.message;error.hidden=false}finally{button.disabled=false}}
  function installAuthGate(){if(document.getElementById('authGate'))return;document.body.insertAdjacentHTML('beforeend',m('[div class="auth-gate" id="authGate"][section class="auth-card"][div class="auth-brand"][span]D[/span][div][b]具身数据质量管控平台[/b][small]生产访问控制[/small][/div][/div][div id="authContent"][/div][/section][/div]'))}
  function renderAuthGate(status,message=''){installAuthGate();const setup=status.setupRequired===true,retry=message.includes('认证服务')?`[button type="button" class="btn auth-retry" id="authRetry"]重新连接认证服务[/button]`:'',content=document.getElementById('authContent'),gate=document.getElementById('authGate');content.innerHTML=m(`[div class="auth-copy"][h1]${setup?'初始化平台管理员':'登录平台'}[/h1][p]${setup?'首次启用需要创建数据治理负责人账号。密码只保存为加盐哈希。':'使用已启用的平台账号继续工作。'}[/p][/div]${message?`[div class="auth-error"]${escapeHtml(message)}[/div]`:''}${retry}[form id="authForm"]${setup?'[label]管理员姓名[/label][input id="authName" autocomplete="name" required placeholder="姓名" /]':''}[label]工作邮箱[/label][input id="authEmail" type="email" autocomplete="username" required placeholder="name@company.com" /][label]密码[/label][input id="authPassword" type="password" autocomplete="${setup?'new-password':'current-password'}" required placeholder="至少 10 位，包含字母和数字" /]${setup?'[label]确认密码[/label][input id="authConfirm" type="password" autocomplete="new-password" required placeholder="再次输入密码" /]':''}[button class="btn primary auth-submit" type="submit"]${setup?'创建管理员并进入平台':'登录'}[/button][/form][div class="auth-security"]本地账号 · HttpOnly 签名会话 · 服务端角色鉴权[/div]`);gate.classList.add('show');document.body.classList.add('auth-locked');document.getElementById('authForm').onsubmit=event=>submitAuth(event,setup);document.getElementById('authRetry')?.addEventListener('click',()=>initAuth());setTimeout(()=>document.getElementById(setup?'authName':'authEmail')?.focus(),50)}
  async function submitAuth(event,setup){event.preventDefault();const button=event.currentTarget.querySelector('button'),name=document.getElementById('authName')?.value.trim()||'',email=document.getElementById('authEmail').value.trim(),password=document.getElementById('authPassword').value,confirm=document.getElementById('authConfirm')?.value||password;if(setup&&password!==confirm){renderAuthGate({setupRequired:true},'两次输入的密码不一致');return}button.disabled=true;button.textContent=setup?'正在初始化…':'正在登录…';try{const response=await rawFetch(setup?'/api/auth/setup':'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,email,password})}),data=await response.json();if(!response.ok)throw new Error(data.error||'认证失败');document.getElementById('authGate').classList.remove('show');document.body.classList.remove('auth-locked');applyAuthUser(data.user);await syncServerState();showToast(setup?'管理员账号已创建':'登录成功')}catch(error){renderAuthGate({setupRequired:setup},error.message)}}
  async function requestAuthStatus(){let lastError;for(let attempt=0;attempt<8;attempt++){try{const response=await rawFetch('/api/auth/status',{cache:'no-store'});if(!response.ok)throw new Error(`认证服务返回 ${response.status}`);return await response.json()}catch(error){lastError=error;if(attempt<7)await new Promise(resolve=>setTimeout(resolve,Math.min(1500,400*2**attempt)))}}throw lastError||new Error('认证服务不可用')}
  function scheduleAuthRetry(){clearTimeout(authRetryTimer);authRetryTimer=setTimeout(async()=>{authRetryTimer=null;await initAuth()},5000)}
  async function initAuth(){try{const status=await requestAuthStatus();clearTimeout(authRetryTimer);authRetryTimer=null;if(status.authenticated){document.getElementById('authGate')?.classList.remove('show');document.body.classList.remove('auth-locked');applyAuthUser(status.user);return true}renderAuthGate(status);return false}catch(error){renderAuthGate({setupRequired:false},'认证服务暂时不可用，请检查平台服务');scheduleAuthRetry();return false}}
  async function logout(){await rawFetch('/api/auth/logout',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});authUser=null;renderAuthGate({setupRequired:false},'已安全退出')}
  globalThis.fetch=async(...args)=>{const route=String(args[0]||''),kind=BACKGROUND_ROUTES[route];if(kind&&String(args[1]?.method||'GET').toUpperCase()==='POST')return backgroundRequest(kind,JSON.parse(args[1]?.body||'{}'));const response=await rawFetch(...args);const url=String(args[0]||'');if(response.status===401&&!url.includes('/api/auth/')&&!authRefreshPending){authRefreshPending=true;setTimeout(async()=>{await initAuth();authRefreshPending=false},0)}return response};
  async function apiPost(path,payload){try{const response=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});const data=await response.json();if(!response.ok)throw new Error(data.error||'服务端请求失败');return data}catch(error){console.warn('[platform-api]',path,error.message);return null}}
  async function syncEngineCapabilities(){try{const response=await fetch('/api/engine/capabilities',{cache:'no-store'});if(!response.ok)return;extWrite('embodiedEngineCapabilities',await response.json())}catch(error){console.warn('[platform-api] engine capability sync unavailable',error.message)}}
  async function syncServerState(){try{const response=await fetch('/api/state?assetLimit=500',{cache:'no-store'});if(!response.ok)return;const remote=await response.json();if(remote.currentUser)applyAuthUser(remote.currentUser);saveAssets(remote.assets||[]);assetPageMeta={total:Number(remote.assetTotal||remote.assets?.length||0),loaded:Number(remote.assets?.length||0),hasMore:remote.assetsTruncated===true};writeStore(storageKey.tasks,remote.tasks||[]);extWrite('embodiedBundles',remote.bundles||[]);extWrite('embodiedQcBatches',remote.qcBatches||[]);extWrite('embodiedAudit',remote.audit||[]);extWrite('embodiedEpisodeTags',remote.episodeTags||{});extWrite('embodiedIssues',remote.issues||[]);extWrite('embodiedAnnotations',remote.annotations||[]);extWrite('embodiedAnnotationStandards',remote.annotationStandards||{});extWrite('embodiedAnnotationGroups',remote.annotationGroups||[]);extWrite('embodiedExceptionReviews',remote.exceptionReviews||[]);extWrite('embodiedV6Workflows',remote.v6Workflows||{});extWrite('embodiedExports',remote.exports||[]);extWrite('embodiedDatasets',remote.datasets||[]);extWrite('embodiedTrainingJobs',remote.trainingJobs||[]);extWrite('embodiedFeedbackSamples',remote.feedbackSamples||[]);extWrite('embodiedNodes',remote.nodes||[]);extWrite('embodiedMembers',remote.members||[]);extWrite('embodiedRolePolicies',remote.rolePolicies||{});extWrite('embodiedAuthMode',remote.authMode||'local');extWrite('embodiedQualityRules',remote.rules||[]);extWrite('embodiedQualitySettings',remote.settings||{});await syncEngineCapabilities();const nodes=remote.nodes||[],online=nodes.filter(node=>node.status==='在线').length,syncStatus=document.getElementById('syncStatus'),syncTime=document.getElementById('syncTime');if(syncStatus)syncStatus.textContent=`已连接 · 资产 ${assetPageMeta.loaded}/${assetPageMeta.total} · ${online}/${nodes.length} 个节点在线`;if(syncTime)syncTime.textContent=`最近同步：${new Date().toLocaleString('zh-CN',{hour12:false})}`;updateProductionIndicators();updateRulesOverview();refreshNotifications();setTimeout(()=>{if(['intake','workflow','assets','episodes','quality','qc','issues','annotation','exports','datasets','training','nodes','users','jobs'].includes(currentPage))showPage(currentPage)},0)}catch(error){const syncStatus=document.getElementById('syncStatus');if(syncStatus)syncStatus.textContent='服务连接异常';console.warn('[platform-api] sync unavailable',error.message)}}
  globalThis.platformUploadAsset=resumableUpload;
  async function inspectMediaFile(file){if(!/^video\//.test(file.type)&&!/[.](mp4|mov|webm|avi)$/i.test(file.name))return null;return new Promise(resolve=>{const video=document.createElement('video'),url=URL.createObjectURL(file),finish=value=>{URL.revokeObjectURL(url);resolve(value)};video.preload='metadata';video.onloadedmetadata=()=>finish({duration:Number(video.duration||0),width:video.videoWidth||0,height:video.videoHeight||0,mime:file.type||''});video.onerror=()=>finish({duration:0,width:0,height:0,mime:file.type||'',decodeError:true});video.src=url})}
  globalThis.platformPersistTask=task=>apiPost('/api/tasks',task);
  const nowLabel=()=>new Date().toLocaleString('zh-CN',{hour12:false});
  const episodeSeed=[
    {id:'EP-UMI-0916-042',type:'UMI',scene:'厨房抓取',task:'餐具整理',duration:'02:48',frames:'5,040',score:96.4,status:'已通过',sync:99.2,complete:99.8,action:97.4,node:'UMI-07'},
    {id:'EP-TELE-0916-118',type:'遥操',scene:'双臂装配',task:'连接器插接',duration:'01:36',frames:'2,880',score:89.7,status:'待复核',sync:91.4,complete:98.6,action:88.9,node:'OP-12'},
    {id:'EP-EGO-0916-207',type:'EGO',scene:'家庭整理',task:'衣物折叠',duration:'04:12',frames:'7,560',score:92.8,status:'待复核',sync:97.5,complete:94.1,action:91.6,node:'EGO-03'},
    {id:'EP-UMI-0916-019',type:'UMI',scene:'零售分拣',task:'货架补货',duration:'02:06',frames:'3,780',score:97.1,status:'已通过',sync:99.6,complete:99.3,action:96.5,node:'UMI-11'},
    {id:'EP-TELE-0916-096',type:'遥操',scene:'精密插接',task:'线束装配',duration:'01:18',frames:'2,340',score:78.6,status:'问题',sync:72.3,complete:96.7,action:81.2,node:'OP-09'},
    {id:'EP-EGO-0916-031',type:'EGO',scene:'仓储拣选',task:'料箱盘点',duration:'03:24',frames:'6,120',score:94.6,status:'已通过',sync:98.4,complete:97.8,action:93.2,node:'EGO-06'}
  ];
  const assetSeed=[
    {id:'AST-0001',name:'厨房抓取-UMI-042',type:'UMI',scene:'家庭服务',format:'MCAP',size:2264924160,records:'2,184 Episodes',node:'UMI-07',model:'ACT-HM-032',qcTemplate:'标准质检',annotationStatus:'已标注',createdAt:'2026/9/12 14:20',score:94.2,status:'已通过'},
    {id:'AST-0002',name:'家庭整理-EGO-207',type:'EGO',scene:'家庭服务',format:'MP4',size:4915200000,records:'218 小时',node:'EGO-03',model:'GR00T-EGO-004',qcTemplate:'标准质检',annotationStatus:'已标注',createdAt:'2026/9/13 09:05',score:90.8,status:'待复核'},
    {id:'AST-0003',name:'双臂装配-OP-118',type:'遥操',scene:'工业装配',format:'HDF5',size:1572864000,records:'4,920 Episodes',node:'OP-12',model:'DP-DA-018',qcTemplate:'全量质检',annotationStatus:'已标注',createdAt:'2026/9/14 16:48',score:88.7,status:'待复核'},
    {id:'AST-0004',name:'零售分拣-UMI-019',type:'UMI',scene:'零售仓储',format:'LeRobot',size:943718400,records:'1,860 Episodes',node:'UMI-11',model:'SmolVLA-RT-011',qcTemplate:'标准质检',annotationStatus:'已标注',createdAt:'2026/9/15 11:12',score:96.1,status:'已通过'}
  ];
  const modelSeed=[
    {id:'ACT-HM-032',policy:'ACT',type:'UMI',dataset:'Household-Manipulation v3.2.1',datasetCount:6,status:'已上线',metric:'成功率 86.4%',updated:'2026/9/12'},
    {id:'DP-DA-018',policy:'Diffusion Policy',type:'遥操',dataset:'DualArm-Assembly v1.8.3',datasetCount:4,status:'已上线',metric:'成功率 91.2%',updated:'2026/9/14'},
    {id:'SmolVLA-RT-011',policy:'SmolVLA',type:'UMI',dataset:'Retail v2.6.0',datasetCount:3,status:'评测中',metric:'成功率 78.9%',updated:'2026/9/15'},
    {id:'GR00T-EGO-004',policy:'GR00T N1',type:'EGO',dataset:'Ego-Pretrain-CN v2.1.0',datasetCount:5,status:'已上线',metric:'成功率 83.5%',updated:'2026/9/13'}
  ];
  const DATA_TYPES=['UMI','EGO','遥操'];
  const IMPORT_GROUPS=[
    {id:'meta',label:'元数据 / 配置',hint:'info、stats、标定、schema、任务配置'},
    {id:'trajectory',label:'轨迹 / 状态',hint:'Parquet、JSONL、CSV、MCAP、关节与传感器流'},
    {id:'media',label:'视频 / 图像',hint:'MP4、MOV、WebM、图片序列或相机流'},
  ];
  const FORMAT_IMPORT_PRESETS=[
    {id:'lerobot-v21',label:'LeRobot v2.1 三组数据包',required:true,description:'目录包含 meta、Parquet 轨迹和视频，按 LeRobot v2.1 结构校验。'},
    {id:'hdf5',label:'HDF5 轨迹 / 传感器数据包',required:false,description:'识别 .h5 / .hdf5 文件，允许单文件或多 Episode 文件组合。'},
    {id:'mcap',label:'MCAP / ROS Bag 轨迹包',required:false,description:'识别 .mcap / .bag 轨迹包，并保留同批次配套文件。'},
    {id:'parquet',label:'Parquet 轨迹数据包',required:false,description:'识别 Parquet 轨迹、状态或表格数据。'},
    {id:'structured',label:'JSON / JSONL / CSV 结构化数据包',required:false,description:'识别配置、任务、标注或结构化传感器数据。'},
    {id:'media',label:'视频 / 图像数据包',required:false,description:'识别视频和图像序列，适合媒体侧数据或补充材料。'},
    {id:'single',label:'单文件 / 多文件兼容导入',required:false,description:'文件组合未命中专用规则时使用；仍会保留自动识别结果。'},
  ];
  const formatPreset=id=>FORMAT_IMPORT_PRESETS.find(item=>item.id===id);
  const IMPORT_PRESETS={
    遥操:[formatPreset('lerobot-v21'),{id:'standard-3',label:'遥操标准三组数据包',required:true,description:'必须包含 meta、轨迹/状态和视频三组文件。'},...FORMAT_IMPORT_PRESETS.slice(1)],
    UMI:[formatPreset('lerobot-v21'),{id:'standard-3',label:'UMI 标准三组数据包',required:true,description:'必须包含 meta、轨迹/状态和视频三组文件。'},...FORMAT_IMPORT_PRESETS.slice(1)],
    EGO:[formatPreset('lerobot-v21'),{id:'standard-3',label:'EGO 标准三组数据包',required:true,description:'必须包含 meta、轨迹/状态和视频三组文件。'},...FORMAT_IMPORT_PRESETS.slice(1)],
  };
  const QC_TEMPLATES=['快速质检','标准质检','全量质检','仅同步检测'];
  const ROLE_NAMES=['数据治理负责人','质量工程师','标注审核员','算法工程师','采集运维'];
  let activeAnnotationId='';
  let activeAnnotationGroupKey='';
  let annotationQueueStatus='all';
  let annotationScopeFilter='all';
  let annotationSegmentStart=null;
  let annotationContextId='';
  let annotationSearch='';
  let annotationBatchSelection=new Set();
  let annotationAutoSaveTimer=null;
  let annotationDraftDirty=false;
  let annotationLastSavedAt='';
  const annotationFpsCache={};
  let activeWorkflowBundleId='';
  let activeExportBundleId='';
  let activeDeliveryFormat='lerobot';
  const selectedAssetIds=new Set();
  function ensureData(){
    const episodes=extRead('embodiedEpisodes',[]),demoIds=new Set(episodeSeed.map(item=>item.id));
    if(!localStorage.getItem('embodiedProductionEpisodeMigration')){extWrite('embodiedEpisodes',episodes.filter(item=>!demoIds.has(item.id)));localStorage.setItem('embodiedProductionEpisodeMigration','1')}
    else if(!localStorage.getItem('embodiedEpisodes'))extWrite('embodiedEpisodes',[]);
    if(!localStorage.getItem('embodiedWorkflowMigration')){extWrite('embodiedAnnotations',[]);extWrite('embodiedExports',[]);localStorage.setItem('embodiedWorkflowMigration','1')}
    else{if(!localStorage.getItem('embodiedAnnotations'))extWrite('embodiedAnnotations',[]);if(!localStorage.getItem('embodiedExports'))extWrite('embodiedExports',[])}
    if(!localStorage.getItem('embodiedNodeMigration')){extWrite('embodiedNodes',[]);extWrite('embodiedMembers',[]);localStorage.setItem('embodiedNodeMigration','1')}
    else{if(!localStorage.getItem('embodiedNodes'))extWrite('embodiedNodes',[]);if(!localStorage.getItem('embodiedMembers'))extWrite('embodiedMembers',[])}
    if(!localStorage.getItem('embodiedAudit'))extWrite('embodiedAudit',[]);
  }
  function addAudit(action,target,detail){const entry={time:nowLabel(),user:authUser?.name||'当前用户',action,target,detail};const logs=extRead('embodiedAudit');logs.unshift(entry);extWrite('embodiedAudit',logs.slice(0,100));apiPost('/api/audit',entry)}
  function typeBadge(type){const cls=type==='UMI'?'type-umi':type==='EGO'?'type-ego':'type-teleop';return m(`[span class="data-type ${cls}"]${escapeHtml(type)}[/span]`)}
  function statusBadge(status){const cls=['已通过','已完成','执行完成','复核完成','清单就绪','已验收','在线','正常','已发布'].includes(status)?'low':['问题','离线','已驳回','已停用','失败','重启中断','确认异常'].includes(status)?'high':'medium';return m(`[span class="status ${cls}"]${escapeHtml(status)}[/span]`)}
  function scoreClass(score){return score>=93?'good':score>=85?'warn':'bad'}
  function updateTrendChart(){
    const box=document.querySelector('.chart-wrap');if(!box)return;
    const runs=extRead('embodiedRuns',[]).filter(run=>run?.summary&&Number.isFinite(Number(run.summary.passRate))).slice(0,7).reverse();
    if(!runs.length){box.innerHTML=m('[div class="empty-inline" style="padding:76px 20px"]尚无真实质检运行记录，执行一次质检后显示趋势[/div]');return}
    const width=700,height=220,padX=50,padY=24,usableW=width-padX*2,usableH=height-48,values=runs.map(run=>Number(run.summary.passRate)),points=values.map((value,index)=>`${padX+(runs.length===1?usableW/2:index*usableW/(runs.length-1))},${padY+(100-Math.max(0,Math.min(100,value)))*usableH/100}`).join(' '),labels=runs.map(run=>String(run.createdAt||run.finishedAt||'').slice(5,10));
    box.innerHTML=`<div class="legend"><span><i style="background:#1d6fe8"></i>质检通过率</span><span><i style="background:#7559d5"></i>运行批次</span></div><svg class="chart" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none"><line class="gridline" x1="42" y1="22" x2="680" y2="22"/><line class="gridline" x1="42" y1="65" x2="680" y2="65"/><line class="gridline" x1="42" y1="108" x2="680" y2="108"/><line class="gridline" x1="42" y1="151" x2="680" y2="151"/><line class="axis" x1="42" y1="194" x2="680" y2="194"/><text x="9" y="26">100</text><text x="14" y="69">95</text><text x="14" y="112">90</text><text x="14" y="155">85</text><text x="14" y="198">80</text><polyline class="la" points="${points}"/>${runs.map((run,index)=>`<circle class="pa" cx="${padX+(runs.length===1?usableW/2:index*usableW/(runs.length-1))}" cy="${padY+(100-Math.max(0,Math.min(100,Number(run.summary.passRate))))*usableH/100}" r="3.5"/>`).join('')}${labels.map((label,index)=>`<text x="${padX+(runs.length===1?usableW/2:index*usableW/(runs.length-1))-12}" y="214">${escapeHtml(label||'--')}</text>`).join('')}</svg>`;
  }
  function updateProductionIndicators(){
    const assets=getAssets(),allAssets=getAllAssets(),issues=extRead('embodiedIssues',[]),open=issues.filter(item=>item.status!=='已关闭'),qcAssets=assets.filter(item=>item.lastQcAt),scored=qcAssets.filter(item=>Number.isFinite(Number(item.score))),passed=qcAssets.filter(item=>item.status==='已通过');
    document.querySelector('#overviewContent .kpi-top')?.firstChild?.replaceWith('已执行质检平均分');
    const trendSubtitle=document.querySelector('.layout-top .panel .panel-sub');if(trendSubtitle)trendSubtitle.textContent='质检通过率随运行变化';
    const healthSubtitle=document.querySelector('.layout-top .panel:nth-child(2) .panel-sub');if(healthSubtitle)healthSubtitle.textContent='三类数据已执行质检平均分';
    const average=scored.length?(scored.reduce((sum,item)=>sum+Number(item.score),0)/scored.length).toFixed(1):'--',passRate=qcAssets.length?`${(passed.length/qcAssets.length*100).toFixed(1)}%`:'--';
    const set=(id,value)=>{const node=document.getElementById(id);if(node)node.textContent=value};set('assetNavCount',assets.length);set('issueNavCount',open.length);set('overviewQualityScore',average);set('overviewPassedAssets',passed.length);set('overviewPassRate',passRate);set('overviewIssueCount',open.length);set('healthScore',average);
    const byType=type=>{const list=scored.filter(item=>item.type===type);return list.length?Number((list.reduce((sum,item)=>sum+Number(item.score),0)/list.length).toFixed(1)):null};[['UMI','healthUmi','healthUmiBar'],['EGO','healthEgo','healthEgoBar'],['遥操','healthTeleop','healthTeleopBar']].forEach(([type,label,bar])=>{const value=byType(type);set(label,value==null?'--':`${value}%`);const node=document.getElementById(bar);if(node)node.style.width=`${value||0}%`});
     const blocked=open.some(item=>item.level==='高');set('healthState',blocked?'存在高优先级问题':open.length?'存在待复核项':'无未关闭质量问题');set('healthSummary',`${qcAssets.length} 个资产已执行证据质检 · ${assets.filter(item=>item.serverFile).length} 个保有原始文件${allAssets.filter(item=>item.isDemo&&!item.serverFile).length?` · ${allAssets.filter(item=>item.isDemo&&!item.serverFile).length} 个未接入资产待补传`:''}`);const ring=document.getElementById('healthRing');if(ring)ring.style.background=`conic-gradient(${blocked?'var(--red)':open.length?'var(--amber)':'var(--green)'} 0 ${Number(average)||0}%,#e9f1ee ${Number(average)||0}%)`;
     const all=document.getElementById('allIssues');if(all)all.textContent=`查看全部 ${open.length} 条 →`;
     updateTrendChart();
    const body=document.getElementById('issueBody');if(body){const top=open.slice(0,4);body.innerHTML=top.length?top.map(issue=>m(`[tr data-type="${escapeHtml(issue.type)}" data-level="${escapeHtml(issue.level)}"][td]${escapeHtml(issue.metric)}：${escapeHtml(issue.detail)}[/td][td]${typeBadge(issue.type)}[/td][td]${escapeHtml(issue.assetName||issue.assetId)}[/td][td]${escapeHtml(issue.metric)}[/td][td]${escapeHtml(issue.updatedAt||issue.createdAt||'--')}[/td][td][span class="status ${issue.level==='高'?'high':'medium'}"]${escapeHtml(issue.level)}[/span][/td][/tr]`)).join(''):m('[tr][td colspan="6"][div class="empty-inline"]当前没有未关闭质量问题[/div][/td][/tr]')}
  }
  function qualityHealthSnapshot(){
    const assets=getAssets(),issues=extRead('embodiedIssues',[]),openIssues=issues.filter(item=>item.status!=='已关闭'),qcAssets=assets.filter(item=>item.lastQcAt),scored=qcAssets.filter(item=>Number.isFinite(Number(item.score))),passed=qcAssets.filter(item=>item.status==='已通过'),withOriginal=assets.filter(item=>item.serverFile),batches=extRead('embodiedQcBatches',[]);
    const average=scored.length?Number((scored.reduce((sum,item)=>sum+Number(item.score),0)/scored.length).toFixed(1)):null,passRate=qcAssets.length?Number((passed.length/qcAssets.length*100).toFixed(1)):0,evidenceRate=assets.length?Number((withOriginal.length/assets.length*100).toFixed(1)):0;
    const byType=DATA_TYPES.map(type=>{const typed=assets.filter(item=>item.type===type),typedQc=qcAssets.filter(item=>item.type===type),typedScored=scored.filter(item=>item.type===type),typedPassed=passed.filter(item=>item.type===type);return {type,total:typed.length,original:typed.filter(item=>item.serverFile).length,qc:typedQc.length,passed:typedPassed.length,average:typedScored.length?Number((typedScored.reduce((sum,item)=>sum+Number(item.score),0)/typedScored.length).toFixed(1)):null,openIssues:openIssues.filter(item=>item.type===type).length}});
    return {assets,openIssues,qcAssets,scored,passed,withOriginal,batches,average,passRate,evidenceRate,highIssues:openIssues.filter(item=>item.level==='高').length,byType};
  }
  function annotationGroupApproved(asset,groups=extRead('embodiedAnnotationGroups',[])){const key=String(asset?.taskId?`TASK:${asset.taskId}`:asset?.bundleId||'');return Boolean(key&&groups.some(item=>item.key===key&&item.status==='已通过'))}
  function isSequenceAsset(asset){return asset?.bundleRole==='trajectory'&&(asset.format==='HDF5_SEQUENCE'||asset.serverFile?.mode==='external-hdf5-sequence')}
  function isUmiSessionAsset(asset){return asset?.bundleRole==='trajectory'&&(asset.format==='UMI_SESSION'||asset.serverFile?.mode==='external-umi-session')}
  function isLogicalEpisodeAsset(asset){return asset?.bundleRole==='trajectory'&&(/episode_\d+\.parquet$/i.test(asset.relativePath||asset.name||'')||isSequenceAsset(asset)||isUmiSessionAsset(asset))}
  function episodeIndexForAsset(asset){if(Number.isInteger(asset?.episodeIndex))return Number(asset.episodeIndex);const match=/episode_(\d+)\.(?:parquet|mp4)$/i.exec(asset?.relativePath||asset?.name||'');return match?Number(match[1]):null}
  function hasEpisodeMediaSource(asset,videos=[]){return Boolean(isSequenceAsset(asset)||isUmiSessionAsset(asset)||videos.length)}
  function packageRequiredRoles(files,stored={}){const preset=String(stored.preset||files[0]?.bundlePreset||''),roles=new Set(files.map(file=>file.bundleRole).filter(Boolean));if(['lerobot-v21','standard-3'].includes(preset))return ['meta','trajectory','media'];if(preset==='media')return ['media'];if(['hdf5','hdf5-sequence','umi-session','mcap','parquet','structured'].includes(preset))return ['trajectory'];if(preset==='single')return roles.has('trajectory')?['trajectory']:roles.has('media')?['media']:roles.has('meta')?['meta']:[];if(roles.has('meta')||roles.has('media'))return [...roles];if(roles.has('trajectory'))return ['trajectory'];return [...roles]}
  function packageHealthRows(snapshot){
    const bundles=new Map();
    snapshot.assets.filter(asset=>asset.bundleId).forEach(asset=>{if(!bundles.has(asset.bundleId))bundles.set(asset.bundleId,{id:asset.bundleId,name:asset.bundleName||asset.bundleId,type:asset.type,files:[],roles:new Set()});const bundle=bundles.get(asset.bundleId);bundle.files.push(asset);if(asset.bundleRole)bundle.roles.add(asset.bundleRole)});
    const storedBundles=new Map(extRead('embodiedBundles',[]).map(item=>[item.id,item]));
    return [...bundles.values()].map(bundle=>{const stored=storedBundles.get(bundle.id)||{},episodes=bundle.files.filter(isLogicalEpisodeAsset),episodeIds=new Set(episodes.map(asset=>asset.id)),issues=snapshot.openIssues.filter(issue=>bundle.files.some(asset=>asset.id===issue.assetId)),annotations=extRead('embodiedAnnotations',[]).filter(item=>episodeIds.has(item.assetId)),annotationPending=episodes.filter(asset=>!annotationGroupApproved(asset)),episodeMediaPending=episodes.filter(asset=>!isSequenceAsset(asset)&&!isUmiSessionAsset(asset)&&!bundle.files.some(media=>media.bundleRole==='media'&&new RegExp(`episode_0*${episodeIndexForAsset(asset)}(?:\\D|$)`,'i').test(media.relativePath||media.name))).length,original=bundle.files.filter(asset=>asset.serverFile).length,qc=bundle.files.filter(asset=>asset.lastQcAt&&asset.inspection?.production?.sha256===asset.serverFile?.sha256&&!asset.inspection.production.error).length,requiredRoles=packageRequiredRoles(bundle.files,stored),missingRoles=requiredRoles.filter(role=>!bundle.roles.has(role)),complete=requiredRoles.length>0&&!missingRoles.length,uploadComplete=original===bundle.files.length&&bundle.files.length>0,ready=complete&&uploadComplete&&episodeMediaPending===0&&qc===bundle.files.length&&bundle.files.every(asset=>asset.status==='已通过')&&!issues.length&&!annotationPending.length,derivedStatus=ready?'可提交验收':!uploadComplete?'上传中':issues.length?'需处理':episodeMediaPending||!complete?'待补齐':qc<bundle.files.length?'待质检':annotationPending.length?'待标注':'待转换',status=ready&&stored.gateVersion==='episode-v2'&&['待验收','已验收','已归档'].includes(stored.status)?stored.status:derivedStatus;return {...bundle,...stored,issueCount:issues.length,annotationCount:annotations.length,annotationPending:annotationPending.length,episodeMediaPending,episodeCount:episodes.length||bundle.files.filter(asset=>asset.bundleRole==='trajectory').length,dataRecordCount:episodes.reduce((sum,asset)=>sum+Number(isSequenceAsset(asset)||isUmiSessionAsset(asset)?(asset.frameCount||asset.serverFile?.fileCount||1):1),0),requiredRoles,missingRoles,uploadComplete,original,qc,complete,ready,status}});
  }
  function intakeTemplate(){
    const snapshot=qualityHealthSnapshot(),packages=packageHealthRows(snapshot),assets=snapshot.assets,roles=['meta','trajectory','media'];
    const totalBytes=assets.reduce((sum,item)=>sum+Number(item.serverFile?.size||item.size||0),0),ready=packages.filter(item=>item.ready).length,open=snapshot.openIssues.length;
    return m(`
      [div class="ext-kpis"]
        [div class="ext-kpi"][span]数据包[/span][b]${packages.length}[/b][small]按导入批次聚合[/small][/div]
        [div class="ext-kpi"][span]已入库资产[/span][b]${assets.length}[/b][small]${formatBytes(totalBytes)} 原始文件[/small][/div]
        [div class="ext-kpi"][span]入库可用[/span][b]${ready}[/b][small]满足文件、质检和问题门禁[/small][/div]
        [div class="ext-kpi"][span]待处置问题[/span][b class="${open?'danger':''}">${open}[/b][small]服务端质量问题单[/small][/div]
      [/div]
      [section class="panel"]
        [div class="panel-head"][div][div class="panel-title"]数据接入 / 入库审核[/div][div class="panel-sub"]参考采集数据工作台，按数据包查看来源、文件分组、Episode 规模和质量状态。</div>[/div]
          [div class="row-actions"][button class="btn primary" id="intakeImport" type="button"][i data-lucide="folder-up"][/i]浏览器上传[/button][button class="btn" id="intakeServerImport" type="button"][i data-lucide="hard-drive"][/i]服务端目录导入[/button][button class="btn" id="intakeWorkflow" type="button"][i data-lucide="route"][/i]打开生产批次[/button][button class="btn" id="intakeRefresh" type="button"][i data-lucide="refresh-cw"][/i]刷新[/button][/div]
        [/div]
        [div class="ext-toolbar"]
          [div class="search"][i data-lucide="search"][/i][input id="intakeSearch" placeholder="搜索数据包、场景、节点或任务" /][/div]
          [select class="filter-select" id="intakeType"][option value="all"]全部类型[/option][option]UMI[/option][option]EGO[/option][option]遥操[/option][/select]
          [select class="filter-select" id="intakeStatus"][option value="all"]全部状态[/option][option]可提交验收[/option][option]待质检[/option][option]待补齐[/option][option]待标注[/option][option]需处理[/option][option]待验收[/option][option]已验收[/option][/select]
          [select class="filter-select" id="intakeRole"][option value="all"]全部分组[/option]${roles.map(role=>`[option value="${role}">${role==='meta'?'元数据':role==='trajectory'?'轨迹 / 状态':'视频 / 图像'}[/option]`).join('')}[/select]
        [/div]
        [div class="table-scroll"][table class="module-table ext-table"][thead][tr][th]数据包名称[/th][th]采集项目 / 场景[/th][th]数据类型[/th][th]文件分组[/th][th]Episodes[/th][th]入库规模[/th][th]质量状态[/th][th]问题[/th][th]操作[/th][/tr][/thead][tbody id="intakeRows"][/tbody][/table][/div]
      [/section]
      [section class="panel"][div class="panel-head"][div][div class="panel-title"]入库规则[/div][div class="panel-sub"]每个数据包至少包含 meta、trajectory、media 三组；原始文件完成上传后才进入质量检测。</div][/div][div class="lineage-grid"][div class="lineage-item"][span]1 · 文件接入[/span][b]保留原始文件指纹</b][small]上传到服务端后记录 SHA-256 和大小[/small][/div][div class="lineage-item"][span]2 · 结构识别[/span][b]识别 LeRobot / Parquet</b][small]自动读取 Episode、帧数和字段统计[/small][/div][div class="lineage-item"][span]3 · 质量门禁[/span][b]证据质检后可验收</b][small]问题单、标注和批次状态都可追溯[/small][/div][/div][/section]`);
  }
  function renderIntakeRows(){
    const body=document.getElementById('intakeRows');if(!body)return;
    const snapshot=qualityHealthSnapshot(),packages=packageHealthRows(snapshot),query=(document.getElementById('intakeSearch')?.value||'').trim().toLowerCase(),type=document.getElementById('intakeType')?.value||'all',status=document.getElementById('intakeStatus')?.value||'all',role=document.getElementById('intakeRole')?.value||'all';
    const rows=packages.filter(item=>{const roleMatch=role==='all'||(item.roles instanceof Set?item.roles.has(role):item.roles?.includes?.(role));const haystack=`${item.name} ${item.id} ${item.type} ${item.files.map(file=>`${file.scene||''} ${file.node||''} ${file.taskName||''} ${file.relativePath||''}`).join(' ')}`.toLowerCase();return (type==='all'||item.type===type)&&(status==='all'||item.status===status)&&roleMatch&&haystack.includes(query)});
    body.innerHTML=rows.length?rows.map(item=>{const scenes=[...new Set(item.files.map(file=>file.scene||'本地导入').filter(Boolean))].join('、')||'本地导入',rolesText=['meta','trajectory','media'].filter(role=>item.roles instanceof Set?item.roles.has(role):item.roles?.includes?.(role)).map(role=>role==='meta'?'元数据':role==='trajectory'?'轨迹':'视频').join(' / ')||'未分组',size=item.files.reduce((sum,file)=>sum+Number(file.serverFile?.size||file.size||0),0),action=item.ready?`[button class="btn" data-intake-workflow="${escapeHtml(item.id)}"]查看批次[/button]`:`[button class="btn" data-intake-qc="${escapeHtml(item.id)}"]去质检[/button]`;return m(`[tr data-intake-row="${escapeHtml(item.id)}" data-intake-type="${escapeHtml(item.type||'')}" data-intake-status="${escapeHtml(item.status)}" data-intake-roles="${escapeHtml(rolesText)}"][td][b]${escapeHtml(item.name)}[/b][br][small]${escapeHtml(item.id)}[/small][/td][td]${escapeHtml(scenes)}[/td][td]${typeBadge(item.type||'待确认')}[/td][td]${escapeHtml(rolesText)}[br][small]${item.files.length} 个文件 · ${item.complete?'三组完整':'仍有缺失'}[/small][/td][td]${item.episodeCount||0}[/td][td]${escapeHtml(formatBytes(size))}[/td][td]${statusBadge(item.status)}[/td][td]${item.issueCount?`[span class="status high"]${item.issueCount}[/span]`:'—'}[/td][td]${action}[/td][/tr]`)}).join(''):m('[tr][td colspan="9"][div class="empty-inline"]当前筛选条件下没有数据包。可点击“导入总文件夹”开始接入。[/div][/td][/tr]');
    body.querySelectorAll('[data-intake-workflow]').forEach(button=>button.onclick=()=>{activeWorkflowBundleId=button.dataset.intakeWorkflow;navigate('workflow',document.querySelector('.nav button[data-page="workflow"]'))});
    body.querySelectorAll('[data-intake-qc]').forEach(button=>button.onclick=()=>navigate('qc',document.querySelector('.nav button[data-page="qc"]')));
  }
  function bindIntake(){
    renderIntakeRows();
    ['intakeSearch','intakeType','intakeStatus','intakeRole'].forEach(id=>document.getElementById(id)?.addEventListener(id==='intakeSearch'?'input':'change',renderIntakeRows));
    document.getElementById('intakeImport')?.addEventListener('click',startImportWizard);
    document.getElementById('intakeServerImport')?.addEventListener('click',openServerDirectoryImport);
    document.getElementById('intakeWorkflow')?.addEventListener('click',()=>navigate('workflow',document.querySelector('.nav button[data-page="workflow"]')));
    document.getElementById('intakeRefresh')?.addEventListener('click',async event=>{const button=event.currentTarget;button.disabled=true;await syncServerState();moduleTemplates.intake=intakeTemplate();showPage('intake');showToast('数据接入状态已刷新');button.disabled=false});
  }
  function openServerDirectoryImport(){
    let box=document.getElementById('serverDirectoryDialog');
    if(!box){box=document.createElement('div');box.id='serverDirectoryDialog';box.className='search-dialog';document.body.appendChild(box)}
    const defaultIndexMode=getQualitySettings().nas?.defaultIndexMode||'strict';
    box.innerHTML=m(`[div class="search-box" style="width:min(680px,calc(100vw - 30px))"][div class="popover-head"][span]服务端目录导入[/span][button class="close" id="serverDirectoryClose"][i data-lucide="x"][/i][/button][/div][div style="padding:18px;display:grid;gap:14px"][div class="issue-evidence"][b]HDF5 帧序列按目录聚合[/b][span]每个包含 HDF5 帧文件的子目录视为一个 Episode，源文件保留在原位置，不复制到上传目录。支持本地磁盘、NAS 映射盘符与 UNC 共享路径。[/span][/div][label]服务端目录路径[/label][input class="input" id="serverRootPath" style="width:100%" placeholder="例如：Z:\\embodied_data\\batch_01 或 \\\\nas\\share\\matching_cable" /][div class="form-row"][div][label]数据包名称[/label][input class="input" id="serverBundleName" style="width:100%" placeholder="留空时使用目录名称" /][/div][div][label]数据类型[/label][select class="select" id="serverDataType" style="width:100%">${DATA_TYPES.map(type=>`[option value="${type}"${type==='遥操'?' selected':''}]${type}[/option]`).join('')}[/select][/div][/div][div class="form-row"][div][label]采集场景[/label][input class="input" id="serverScene" style="width:100%" placeholder="例如：线缆装配" /][/div][div][label]索引方式[/label][select class="select" id="serverIndexMode" style="width:100%"][option value="fast"${defaultIndexMode==='fast'?' selected':''}]快速元数据索引（NAS/TB 级推荐，秒级入库）[/option][option value="strict"${defaultIndexMode!=='fast'?' selected':''}]严格全量 SHA-256（导入时逐字节校验）[/option][/select][/div][/div][p id="serverImportStatus" role="status" aria-live="polite" style="margin:0;color:var(--muted)"></p][div class="modal-foot" style="padding:6px 0 0"][button class="btn" id="serverImportCancel"]取消[/button][button class="btn primary" id="serverImportSubmit"][i data-lucide="scan-folder"][/i]扫描并登记[/button][/div][/div]`);lucide.createIcons();
    box.classList.add('show');
    const importEvidence=box.querySelector('.issue-evidence');importEvidence.querySelector('b').textContent='UMI Session / HDF5 帧序列（支持 NAS 挂载）';importEvidence.querySelector('span').textContent='选择 UMI 时按 session_* 自动聚合并保留源文件；选择遥操时按 HDF5 帧目录聚合，TB 级 NAS 建议使用“快速元数据索引”。';
    const close=()=>box.classList.remove('show');
    document.getElementById('serverDirectoryClose').onclick=close;document.getElementById('serverImportCancel').onclick=close;
    box.onclick=event=>{if(event.target===box)close()};
    document.getElementById('serverRootPath').focus();
    document.getElementById('serverImportSubmit').onclick=async event=>{
      const button=event.currentTarget,rootPath=document.getElementById('serverRootPath').value.trim(),bundleName=document.getElementById('serverBundleName').value.trim(),type=document.getElementById('serverDataType').value,scene=document.getElementById('serverScene').value.trim(),indexMode=document.getElementById('serverIndexMode')?.value||'strict',status=document.getElementById('serverImportStatus');
      if(!rootPath){showToast('请输入服务端目录路径');return}
      button.disabled=true;status.textContent=indexMode==='fast'?'正在按快速元数据索引扫描目录并聚合 Episode，不读取大文件内容…':'正在扫描目录、计算 SHA-256 并聚合 Episode，不复制源文件…';
      try{
        const response=await rawFetch('/api/imports/server-directory',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({rootPath,bundleName,type,scene,preset:'auto',indexMode})}),data=await response.json();if(!response.ok)throw new Error(data.error||'服务端目录导入失败');
        await syncServerState();close();moduleTemplates.intake=intakeTemplate();showPage('intake');showToast(data.createdCount===0?`目录已识别 ${data.scan.episodeCount} 个 Episode，均已登记，无需重复导入`:`已新增 ${data.createdCount} 个 Episode（${data.scan.indexMode==='fast'?'快速元数据索引':'SHA-256 严格索引'}）· 目录共 ${data.scan.episodeCount} 个 Episode · ${data.scan.mode==='umi-session'?`${data.scan.frameCount||0} 个 RGB 帧`:`${data.scan.fileCount} 个 HDF5 帧`} · ${formatBytes(data.scan.totalBytes)}`)
      }catch(error){const message=error instanceof TypeError&&/failed to fetch/i.test(error.message)?'服务连接中断。请刷新页面确认服务恢复后重试；目录扫描已移至后台线程，不应再阻塞服务。':error.message;status.textContent=message;showToast(message)}finally{button.disabled=false}
    };
  }
  function bundleBlockers(item){
    const blockers=[];
    if(!item.complete)blockers.push(`缺少 ${(item.missingRoles||[]).map(role=>role==='trajectory'?'data':role).join('、')||'必需数据分组'}`);
    if(item.original<item.files.length)blockers.push(`原始文件 ${item.original}/${item.files.length}`);
    if(item.qc<item.files.length)blockers.push(`缺少当前版本完整检查 ${item.files.length-item.qc} 个文件`);
    if(item.files.some(asset=>asset.status!=='已通过'))blockers.push(`${item.files.filter(asset=>asset.status!=='已通过').length} 个文件尚未通过质检`);
    if(item.episodeMediaPending)blockers.push(`${item.episodeMediaPending} 个 Episode 缺少匹配视频`);
    if(item.issueCount)blockers.push(`${item.issueCount} 条未关闭质量问题`);
    if(item.annotationPending)blockers.push(`${item.annotationPending}/${item.episodeCount} 个 Episode 所属任务或数据集的指令尚未审核通过`);
    return blockers;
  }
  async function updateBundleStatus(id,status){
    try{const response=await fetch('/api/bundles/status',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,status,note:status==='待验收'?'数据包已满足文件、质检和问题闭环门禁':status==='已验收'?'数据包验收签署完成':'数据包已归档'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'数据包验收状态更新失败');extWrite('embodiedBundles',data.bundles||[]);showToast(status==='待验收'?'数据包已提交验收':status==='已验收'?'数据包已验收通过':'数据包已归档');openHealthDetail()}catch(error){showToast(error.message)}}
  function openHealthDetail(){
    const snapshot=qualityHealthSnapshot(),packages=packageHealthRows(snapshot),box=document.getElementById('healthDetailDialog');if(!box)return;
    const state=snapshot.highIssues?'存在验收阻断':snapshot.openIssues.length?'存在待复核项':'质量门禁已通过',score=snapshot.average==null?'--':snapshot.average.toFixed(1),lastBatch=snapshot.batches[0];
    const typeRows=snapshot.byType.map(item=>`[tr][td]${typeBadge(item.type)}[/td][td]${item.total}[/td][td]${item.original}[/td][td]${item.qc}[/td][td]${item.average==null?'尚无评分':item.average.toFixed(1)}[/td][td]${item.passed}[/td][td]${item.openIssues}[/td][/tr]`).join('');
    const completePackages=packages.filter(item=>item.ready).length,packageRows=packages.length?packages.map(item=>{const action=item.status==='可提交验收'&&item.ready?`[button class="btn" data-bundle-status="待验收" data-bundle-id="${escapeHtml(item.id)}"]提交验收[/button]`:item.status==='待验收'?`[button class="btn primary" data-bundle-status="已验收" data-bundle-id="${escapeHtml(item.id)}"]签署验收[/button]`:item.status==='已验收'?`[button class="btn" data-bundle-status="已归档" data-bundle-id="${escapeHtml(item.id)}"]归档[/button]`:'[span style="color:#98a2b4"]—[/span]';return `[tr][td][b]${escapeHtml(item.name)}[/b][br][small]${escapeHtml(item.id)}[/small][/td][td]${typeBadge(item.type)}[/td][td]${item.files.length}[/td][td]${item.complete?'完整':'缺少分组'}[/td][td]${item.original}/${item.files.length}[/td][td]${item.qc}/${item.files.length}[/td][td]${item.issueCount}[/td][td]${statusBadge(item.status)}[/td][td]${action}[/td][/tr]`}).join(''):m('[tr][td colspan="9"][div class="empty-inline"]当前没有成组数据包，请从导入向导按组导入数据[/div][/td][/tr]');
    box.innerHTML=m(`
      [div class="search-box" style="width:min(900px,calc(100vw - 30px))"]
        [div class="popover-head"][span]质量健康度详情[/span][button class="close" id="healthDetailClose" title="关闭"][i data-lucide="x"][/i][/button][/div]
        [div style="padding:18px;max-height:72vh;overflow:auto"]
          [div class="ext-kpis"]
            [div class="ext-kpi"][span]综合质量分[/span][b]${score}[/b][small]仅统计已执行证据质检的资产[/small][/div]
            [div class="ext-kpi"][span]证据覆盖率[/span][b]${snapshot.evidenceRate.toFixed(1)}%[/b][small]${snapshot.withOriginal.length}/${snapshot.assets.length} 个资产保有原始文件[/small][/div]
            [div class="ext-kpi"][span]质检通过率[/span][b]${snapshot.passRate.toFixed(1)}%[/b][small]${snapshot.passed.length}/${snapshot.qcAssets.length} 个已检资产通过[/small][/div]
            [div class="ext-kpi"][span]未关闭问题[/span][b]${snapshot.openIssues.length}[/b][small]其中 ${snapshot.highIssues} 个高优先级阻断[/small][/div]
            [div class="ext-kpi"][span]数据包可验收率[/span][b]${packages.length?`${(completePackages/packages.length*100).toFixed(1)}%`:'--'}[/b][small]${completePackages}/${packages.length} 个数据包满足三组与质检门禁[/small][/div]
          [/div]
          [section style="margin-top:18px"]
            [div class="panel-head" style="padding:0 0 10px"][div][div class="panel-title"]当前判定：${state}[/div][div class="panel-sub"]数据来自服务端真实资产、原始文件、质检结果和问题单，不使用演示数据[/div][/div][/div]
            [div class="table-scroll"][table class="module-table ext-table"][thead][tr][th]数据类型[/th][th]资产数[/th][th]原始文件[/th][th]已质检[/th][th]平均分[/th][th]已通过[/th][th]未关闭问题[/th][/tr][/thead][tbody]${typeRows}[/tbody][/table][/div]
          [/section]
          [section style="margin-top:18px"]
            [div class="panel-head" style="padding:0 0 10px"][div][div class="panel-title"]数据包验收门禁</div][div class="panel-sub"]以 meta、data、video 三组为最小交付单元，全部原始文件已接入、质检完成且问题关闭后才可验收[/div][/div]
            [div class="table-scroll"][table class="module-table ext-table"][thead][tr][th]数据包[/th][th]类型[/th][th]文件数[/th][th]分组完整性[/th][th]原始文件[/th][th]已质检[/th][th]问题数[/th][th]状态[/th][th]操作[/th][/tr][/thead][tbody]${packageRows}[/tbody][/table][/div]
          [/section]
          [section style="margin-top:18px"]
            [div class="panel-title" style="font-size:12px;margin-bottom:10px"]验收覆盖[/div]
            [div class="metric"][div class="metric-line"][span]原始证据覆盖率[/span][b]${snapshot.evidenceRate.toFixed(1)}%[/b][/div][div class="progress"][i style="width:${snapshot.evidenceRate}%"][/i][/div][/div]
            [div class="metric" style="margin-top:12px"][div class="metric-line"][span]已质检资产通过率[/span][b]${snapshot.passRate.toFixed(1)}%[/b][/div][div class="progress"][i class="${snapshot.passRate<90?'warn':''}" style="width:${snapshot.passRate}%"][/i][/div][/div]
          [/section]
          [section style="margin-top:18px;padding-top:15px;border-top:1px solid rgba(120,150,190,.18)"][div class="panel-title" style="font-size:12px"]最近质检批次[/div][div class="panel-sub" style="margin-top:7px"]${lastBatch?`${escapeHtml(lastBatch.id)} · ${escapeHtml(lastBatch.template||'标准质检')} · 通过率 ${Number(lastBatch.passRate||0).toFixed(1)}% · ${escapeHtml(lastBatch.createdAt||lastBatch.time||'时间未知')}`:'尚未产生质检批次'}</div][/section]
        [/div]
        [div class="modal-foot"][button class="btn" id="healthDetailCancel"]关闭[/button][button class="btn primary" id="healthDetailQc"][i data-lucide="shield-check"][/i]前往质量检测中心[/button][/div]
      [/div]`);
    box.classList.add('show');lucide.createIcons();
    const close=()=>box.classList.remove('show');document.getElementById('healthDetailClose').onclick=close;document.getElementById('healthDetailCancel').onclick=close;document.getElementById('healthDetailQc').onclick=()=>{close();navigate('qc',document.querySelector('.nav button[data-page="qc"]'))};box.querySelectorAll('[data-bundle-status]').forEach(button=>button.onclick=()=>updateBundleStatus(button.dataset.bundleId,button.dataset.bundleStatus));box.querySelectorAll('tbody tr').forEach(row=>{const id=row.querySelector('small')?.textContent?.trim(),cell=row.lastElementChild;if(!id||!cell||cell.querySelector('[data-bundle-report]'))return;const button=document.createElement('button');button.className='btn';button.dataset.bundleReport=id;button.title='下载数据包验收报告';button.innerHTML='<i data-lucide="file-check-2"></i>报告';button.onclick=async()=>{button.disabled=true;try{const response=await fetch(`/api/bundles/${encodeURIComponent(id)}/report`,{cache:'no-store'});if(!response.ok){const data=await response.json().catch(()=>({}));throw new Error(data.error||'验收报告生成失败')}const blob=await response.blob(),url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=`${id}-acceptance-report.json`;link.click();URL.revokeObjectURL(url)}catch(error){showToast(error.message)}finally{button.disabled=false}};cell.appendChild(button)});lucide.createIcons();
  }
  function formatDurationSeconds(value){const seconds=Math.max(0,Math.round(Number(value)||0));return `${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`}
  function episodeVideoSources(asset,index,assets=getAssets()){return assets.filter(item=>item.bundleId===asset.bundleId&&item.bundleRole==='media'&&item.serverFile&&new RegExp(`episode_0*${index}(?:\\D|$)`,'i').test(item.relativePath||item.name))}
  function episodeVideoViewKey(asset){const value=String(asset?.relativePath||asset?.name||'').replaceAll('\\','/'),match=value.match(/observation\.images\.([^/]+)/i);return match?match[1]:String(asset?.name||asset?.id||'view')}
  function episodeVideoViewLabel(asset){const key=episodeVideoViewKey(asset),labels={head:'头部视角',left:'左侧视角',right:'右侧视角',fourth:'第四视角'};return labels[key.toLowerCase()]||key}
  function getEpisodes(){
    const assets=getAssets();
    return assets.filter(isLogicalEpisodeAsset).map(asset=>{
      const index=episodeIndexForAsset(asset),frames=Number(asset.frameCount??asset.serverFile?.contentCheck?.recordCount??0)||null,preview=episodePreviewStates.get(asset.id)||null,videoSources=episodeVideoSources(asset,index,assets),generatedPreview=isSequenceAsset(asset)||isUmiSessionAsset(asset),externalVideo=!generatedPreview&&videoSources.length>0,fps=Number(asset.inspection?.production?.hdf5?.sequence?.observedFps||asset.inspection?.production?.umi?.metrics?.cameraFps||preview?.preview?.fps||asset.mediaMetadata?.fps||20),duration=preview?.preview?.durationSeconds??(frames&&fps?frames/fps:null);
      return {id:`${asset.bundleId}:EP-${String(index??0).padStart(6,'0')}`,assetId:asset.id,bundleId:asset.bundleId,episodeIndex:index,type:asset.type,scene:asset.scene,task:asset.bundleName||asset.name,fps,frameCount:frames||0,duration:duration?formatDurationSeconds(duration):'--',durationSeconds:duration||null,frames:frames||'--',score:asset.lastQcAt?asset.score:0,status:asset.status||'待质检',qualityTier:asset.qualityTier||null,qualityTierNote:asset.qualityTierNote||'',segments:Array.isArray(asset.temporalSegments)?asset.temporalSegments:[],externalVideo,generatedPreview,previewStatus:preview?.status||(externalVideo?'ready':'not_generated'),preview:preview?.preview||null,previewMessage:preview?.message||''};
    });
  }
  async function refreshEpisodePreviewStates(poll=true){
    const assets=getAssets().filter(asset=>isSequenceAsset(asset)||isUmiSessionAsset(asset)),ids=assets.map(asset=>asset.id);
    if(!ids.length)return;
    try{
      const response=await rawFetch(`/api/episodes/previews?assetIds=${encodeURIComponent(ids.join(','))}`,{cache:'no-store'});if(!response.ok)return;
      const data=await response.json(),next=new Map();
      (data.previews||[]).forEach(item=>next.set(item.assetId,item));episodePreviewStates=next;
      if(document.getElementById('episodeRows')){renderEpisodeRows();updateEpisodePreviewKpis()}
      for(const id of [...episodePreviewOpenAfter]){const state=episodePreviewStates.get(id);if(state?.status==='ready'){episodePreviewOpenAfter.delete(id);openEpisode(`${next.get(id)?.bundleId||getAssets().find(asset=>asset.id===id)?.bundleId}:EP-${String(episodeIndexForAsset(getAssets().find(asset=>asset.id===id))??0).padStart(6,'0')}`)}}
      for(const [id,episodeId] of [...episodePreviewExceptionAfter]){if(episodePreviewStates.get(id)?.status==='ready'){episodePreviewExceptionAfter.delete(id);openExceptionReview(episodeId)}}
      const active=[...next.values()].some(item=>['queued','running'].includes(item.status));
      clearTimeout(episodePreviewPollTimer);
      if(poll&&active)episodePreviewPollTimer=setTimeout(()=>refreshEpisodePreviewStates(true),1500);
    }catch(error){console.warn('[episode-preview-status]',error.message)}
  }
  function updateEpisodePreviewKpis(){
    const episodes=getEpisodes(),playable=episodes.filter(item=>item.previewStatus==='ready').length,box=document.getElementById('episodePlayableKpi');if(box)box.textContent=String(playable);
  }
  async function requestEpisodePreview(assetId,openAfter=false,exceptionEpisodeId=''){
    const state=episodePreviewStates.get(assetId);
    if(state?.status==='ready'){if(openAfter)openEpisode(`${getAssets().find(asset=>asset.id===assetId)?.bundleId}:EP-${String(episodeIndexForAsset(getAssets().find(asset=>asset.id===assetId))??0).padStart(6,'0')}`);return state.preview}
    if(['queued','running'].includes(state?.status)){if(openAfter)episodePreviewOpenAfter.add(assetId);if(exceptionEpisodeId)episodePreviewExceptionAfter.set(assetId,exceptionEpisodeId);showToast('预览任务已在队列中');return null}
    episodePreviewStates.set(assetId,{assetId,status:'queued',completed:0,total:0,message:'等待生成预览'});renderEpisodeRows();
    try{
      const response=await rawFetch('/api/jobs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({kind:'preview',payload:{assetId}})}),data=await response.json();if(!response.ok)throw new Error(data.error||'预览任务创建失败');
      episodePreviewStates.set(assetId,{assetId,status:data.job.status,jobId:data.job.id,completed:Number(data.job.completed||0),total:Number(data.job.total||0),message:data.job.message||'等待生成预览'});
      if(openAfter)episodePreviewOpenAfter.add(assetId);if(exceptionEpisodeId)episodePreviewExceptionAfter.set(assetId,exceptionEpisodeId);renderEpisodeRows();await refreshBackgroundJobs();await refreshEpisodePreviewStates(false);if(!episodePreviewPollTimer)episodePreviewPollTimer=setTimeout(()=>refreshEpisodePreviewStates(true),1200);showToast('Episode 预览已进入后台任务');return null;
    }catch(error){episodePreviewStates.set(assetId,{assetId,status:'failed',message:error.message});renderEpisodeRows();showToast(error.message);return null}
  }
  function normalizeAsset(asset,index){
    const score=Number(asset.score||0),type=DATA_TYPES.includes(asset.type)?asset.type:'待确认';
    const normalizedStatus=type==='待确认'?'待确认类型':asset.status||(score?(score>=90?'已通过':'待复核'):'待质检');
    return {id:asset.id||'AST-'+String(index+1).padStart(4,'0'),name:asset.name,type,scene:asset.scene||'本地导入',format:asset.format||'RAW',size:asset.size||0,records:asset.records??'已接入',node:asset.node||'本地导入',taskId:asset.taskId||'',taskName:asset.taskName||'',model:asset.model||'未关联',qcTemplate:asset.qcTemplate||'标准质检',annotationStatus:asset.annotationStatus||'未标注',createdAt:asset.createdAt||nowLabel(),score,status:normalizedStatus,lastQcAt:asset.lastQcAt||'',inspection:asset.inspection||null,mediaMetadata:asset.mediaMetadata||null,bundleId:asset.bundleId||'',bundleName:asset.bundleName||'',bundlePreset:asset.bundlePreset||'',bundleRole:asset.bundleRole||'',bundleRoleLabel:asset.bundleRoleLabel||'',bundleFileIndex:asset.bundleFileIndex||0,bundleFileCount:asset.bundleFileCount||0,relativePath:asset.relativePath||asset.name||'',sourceRoot:asset.sourceRoot||'',sourceFolder:asset.sourceFolder||'',sourceDirectory:asset.sourceDirectory||'',episodeIndex:Number.isInteger(Number(asset.episodeIndex))?Number(asset.episodeIndex):null,frameCount:Number.isFinite(Number(asset.frameCount))?Number(asset.frameCount):null,isDemo:Boolean(asset.isDemo),serverFile:asset.serverFile||null,serverManaged:Boolean(asset.serverManaged)};
  }
  let assetCache=null,currentAssetFilteredIds=[],assetRenderLimit=300;
  function getAllAssets(){if(!assetCache)assetCache=extRead(storageKey.assets).map(normalizeAsset);return assetCache}
  function getAssets(){return getAllAssets().filter(asset=>!asset.isDemo)}
  function findAsset(name){return getAssets().find(item=>item.name===name)}
  function daysFromNow(){return new Date().toLocaleString('zh-CN',{hour12:false})}
  function saveAssets(list){assetCache=list.map((item,index)=>normalizeAsset(item,index));extWrite(storageKey.assets,assetCache.slice(-500))}
  function ensureAssets(){
    const existing=getAssets();
    if(!existing.length)saveAssets([]);
    localStorage.setItem('embodiedAssetsSeeded','production-disabled');
  }
  function getModels(){const assets=getAssets();return [...new Set(assets.map(asset=>asset.model).filter(model=>model&&model!=='未关联'))].map(id=>({id,type:assets.find(asset=>asset.model===id)?.type||'待确认'}))}
  function modelOf(name){return getModels().find(model=>model.id===name)}
  const NAV_GROUPS={
    batch:{label:'批次总览',icon:'layout-dashboard',default:'overview',items:[['overview','批次概览'],['workflow','批次处理'],['intake','数据接入'],['annotation','标注与审核']]},
    data:{label:'数据浏览',icon:'database',default:'assets',items:[['assets','数据资产'],['episodes','Episode 浏览']]},
    diagnostics:{label:'运行诊断',icon:'activity',default:'jobs',items:[['jobs','任务中心'],['qc','质量检测'],['issues','问题中心'],['runs','运行记录']]},
    delivery:{label:'交付核验',icon:'package-check',default:'exports',items:[['exports','导出与交付'],['datasets','数据集版本']]},
    admin:{label:'系统管理',icon:'settings-2',default:'tasks',items:[['tasks','采集任务'],['nodes','采集节点'],['quality','质量规则'],['users','成员与权限'],['audit','审计日志']]}
  };
  const PAGE_GROUP={overview:'batch',workflow:'batch',intake:'batch',annotation:'batch',assets:'data',episodes:'data',jobs:'diagnostics',qc:'diagnostics',issues:'diagnostics',runs:'diagnostics',exports:'delivery',datasets:'delivery',tasks:'admin',nodes:'admin',quality:'admin',users:'admin',audit:'admin'};
  function installNavigation(){
    Object.assign(pageNames,{intake:['数据接入','参考采集数据工作台，管理总文件夹导入、入库审核和数据包分组。'],workflow:['生产批次','导入、检查、问题处理、标注审核、验收和交付集中推进。'],qc:['质量检测中心','选择检测范围与规则模板，执行质检并查看报告与问题明细。'],runs:['运行记录','查看每次质检运行的证据摘要。'],episodes:['Episode 浏览','查看轨迹、对应视频、质检状态和标注。'],annotation:['标注与审核','选择任务或数据集，维护一次统一标准；自动保存、批量送审并集中处理异常。'],jobs:['任务中心','按生产任务和数据包查看上传、清洗、质检、标注、转换进度及后台执行记录。'],exports:['导出与交付','统一转换为 LeRobot v3.0 训练交付，执行官方加载与独立验包，并生成 Manifest、校验证据和标注 JSONL。'],nodes:['采集节点','查看已登记节点的连接状态、容量和版本。'],audit:['审计日志','追踪数据、规则、审核和导出操作。']});
    pageNames.overview=['批次总览','查看批次导入、质检、标注、验收与交付的整体进度。'];
    const make=(page,icon,label)=>{const button=document.createElement('button');button.dataset.page=page;button.title=label;button.setAttribute('aria-label',label);button.innerHTML=m(`[i data-lucide="${icon}"][/i][span]${label}[/span]`);button.onclick=()=>navigate(page,button);return button};
    const primary=document.querySelectorAll('.nav')[0];
    primary.insertBefore(make('intake','folder-input','数据接入'),primary.children[1]);
    primary.insertBefore(make('workflow','route','生产批次'),primary.children[2]);
    const qcButton=make('qc','shield-check','质量检测中心');
    primary.insertBefore(qcButton,primary.children[3]);
    primary.append(make('episodes','gallery-horizontal-end','Episode 浏览'),make('annotation','scan-search','标注与审核'),make('exports','package-check','导出与交付'),make('runs','list-tree','运行记录'));
    const admin=document.querySelectorAll('.nav')[1];
    admin.insertBefore(make('nodes','radio-tower','采集节点'),admin.children[1]);
    admin.insertBefore(make('audit','scroll-text','审计日志'),admin.lastElementChild);
    const primaryNav=document.querySelectorAll('.nav')[0],adminNav=document.querySelectorAll('.nav')[1];
    primaryNav.innerHTML='';adminNav.innerHTML='';
    const makeGroup=(key,group)=>{const button=document.createElement('button');button.dataset.navGroup=key;button.dataset.page=group.default;button.title=group.label;button.setAttribute('aria-label',group.label);button.innerHTML=m(`[i data-lucide=${group.icon}][/i][span]${group.label}[/span]`);button.onclick=()=>navigate(group.default,button);return button};
    ['batch','data','diagnostics','delivery'].forEach(key=>primaryNav.appendChild(makeGroup(key,NAV_GROUPS[key])));
    adminNav.appendChild(makeGroup('admin',NAV_GROUPS.admin));
    const content=document.querySelector('.content'),context=document.createElement('div');
    context.id='contextNav';context.className='context-nav';content.firstElementChild.insertAdjacentElement('afterend',context);
    document.getElementById('pageTitle').textContent=pageNames.overview[0];document.getElementById('crumbCurrent').textContent=pageNames.overview[0];document.getElementById('pageDesc').textContent=pageNames.overview[1];
    renderContextNavigation('overview');
  }
  function renderContextNavigation(key){
    const groupKey=PAGE_GROUP[key]||'batch',group=NAV_GROUPS[groupKey],context=document.getElementById('contextNav');if(!group||!context)return;
    document.querySelectorAll('[data-nav-group]').forEach(item=>item.classList.toggle('active',item.dataset.navGroup===groupKey));
    const counts={assets:'assetNavCount',issues:'issueNavCount',quality:'ruleNavCount'};
    context.innerHTML=group.items.map(([page,label])=>`<button type=button data-context-page=${page} class=${page===key?'active':''}>${label}${counts[page]?`<span class=count id=${counts[page]}>0</span>`:''}</button>`).join('');
    context.querySelectorAll('[data-context-page]').forEach(item=>item.onclick=()=>navigate(item.dataset.contextPage,item));
    const setCount=(id,value)=>{const node=document.getElementById(id);if(node)node.textContent=String(value)};setCount('assetNavCount',getAssets().filter(asset=>!asset.isDemo).length);setCount('issueNavCount',extRead('embodiedIssues',[]).filter(issue=>issue.status!=='已关闭').length);setCount('ruleNavCount',extRead('embodiedQualityRules',[]).filter(rule=>rule.enabled!==false).length);
    lucide.createIcons();
  }
  function navigate(key,button){
    const required=PAGE_ACCESS[key]||[];
    if(authUser&&required.length&&!can(...required)){showToast('当前角色无权访问该模块');key='overview';button=document.querySelector('.nav button[data-page="overview"]')}
    renderContextNavigation(key);
    const page=pageNames[key]||pageNames.overview;
    document.getElementById('pageTitle').textContent=page[0];
    document.getElementById('crumbCurrent').textContent=page[0];
    document.getElementById('pageDesc').textContent=page[1];
    showPage(key);renderContextNavigation(key);
  }
  function workflowStages(selected,assets,openIssues,batches,exportsList,accepted,delivered){
    const episodes=assets.filter(isLogicalEpisodeAsset),annotations=extRead('embodiedAnnotations',[]).filter(item=>episodes.some(asset=>asset.id===item.assetId)),annotationComplete=episodes.length>0&&episodes.every(asset=>annotationGroupApproved(asset)),approved=episodes.filter(asset=>annotationGroupApproved(asset)).length;
    const cleanCount=assets.filter(asset=>asset.serverFile&&asset.inspection?.empty!==true&&asset.serverFile.contentCheck?.valid!==false&&asset.serverFile.deepCheck?.status!=='invalid').length;
    const assetIds=new Set(assets.map(asset=>asset.id)),cleanDone=assets.length>0&&cleanCount===assets.length,qcDone=assets.length>0&&assets.every(item=>item.lastQcAt),reviewDone=annotationComplete&&approved===episodes.length,issueDone=qcDone&&openIssues.length===0&&reviewDone,latestBatch=batches.find(batch=>Array.isArray(batch.targetIds)&&batch.targetIds.some(id=>assetIds.has(id))),latestExport=exportsList.find(job=>selected&&((job.batchId===selected.id)||(job.batchIds||[]).includes(selected.id))),convertDone=Boolean(latestExport?.format),deliverDone=Boolean(latestExport&&latestExport.status==='清单就绪');
    return [
      {key:'import',label:'上传 / 导入',done:assets.length>0,detail:assets.length?`${assets.length} 个资产已入库`:'等待选择总文件夹',action:'import'},
      {key:'clean',label:'数据清洗',done:cleanDone,detail:assets.length?`基础检查 ${cleanCount}/${assets.length}`:'导入后自动检查文件结构',action:'clean'},
      {key:'select',label:'数据筛选',done:Boolean(selected&&assets.length),detail:selected?`${assets.length} 个资产已纳入当前批次`:'先选择一个生产批次',action:'select'},
      {key:'annotate',label:'数据标注',done:annotationComplete,detail:!qcDone?'质检后生成 Episode 标注队列':episodes.length?`${annotations.length}/${episodes.length} 个 Episode 已填写标注`:'未识别 Episode 轨迹',action:'annotate'},
      {key:'review',label:'标注审核',done:reviewDone,detail:annotationComplete?`${approved}/${episodes.length} 个 Episode 已通过审核`:'完成标注后进入独立审核',action:'review'},
      {key:'quality',label:'数据质检',done:qcDone,detail:latestBatch?`${latestBatch.id} · 通过率 ${latestBatch.passRate}%`:'等待执行证据质检',action:'quality'},
      {key:'convert',label:'格式转换',done:convertDone,detail:latestExport?`已记录 ${latestExport.format} 交付格式`:'验收通过后生成格式清单',action:'convert'},
      {key:'deliver',label:'打包交付',done:deliverDone,detail:deliverDone?`Manifest ${latestExport.id} 已就绪`:'完成验收后生成可追溯交付清单',action:'deliver'},
    ];
  }
  function v6WorkflowMarkup(workflow){
    if(!workflow)return '';
    const modeLabel={system:'系统',human:'人工',algorithm:'算法',server:'服务端'},statusLabel={done:'已完成',pending:'待执行',unavailable:'未接入'};
    return `<section class="panel v6-workflow-panel"><div class="panel-head"><div><div class="panel-title">V6 数据流水线模板</div><div class="panel-sub">V5 已停用；当前按 V6 主流程展示。未接入节点明确标记，不伪造处理结果。</div></div><span class="v6-progress">${workflow.doneNodes}/${workflow.totalNodes} 节点完成</span></div><div class="v6-summary"><div><b>${workflow.progress}%</b><span>模板完成度</span></div><div><b>${workflow.availableNodes}</b><span>已接入能力</span></div><div><b>${workflow.unavailableNodes}</b><span>待接入节点</span></div><div><b>${workflow.availableProgress}%</b><span>可用能力完成度</span></div></div><div class="v6-groups">${(workflow.groups||[]).map(group=>`<div class="v6-group ${group.conditional?'conditional':''}"><div class="v6-group-head"><b>${escapeHtml(group.name)}</b>${group.conditional?'<small>条件分支</small>':''}</div><div class="v6-node-list">${(group.nodes||[]).map(node=>`<button type="button" class="v6-node ${node.status}" data-v6-action="${escapeHtml(node.action||'workflow')}" title="${escapeHtml(node.note||'')}"${node.status==='unavailable'?' disabled':''}><span class="v6-dot"></span><span><b>${escapeHtml(node.name)}</b><small>${modeLabel[node.mode]||node.mode} · ${statusLabel[node.status]||node.status}</small></span></button>`).join('')}</div></div>`).join('')}</div><div class="v6-footnote">待接入：${workflow.blockedByUnavailable.length?escapeHtml(workflow.blockedByUnavailable.join('、')):'无'}。这些节点需要对应算法、人工任务或转换器接入后才能视为 V6 完整闭环。</div></section>`;
  }
  const bundleDiagnosticsUiCache=new Map();
  function renderWorkspaceHeatmapMarkup(cov){
    const grid=Array.isArray(cov?.grid)&&cov.grid.length===8?cov.grid:Array.from({length:8},()=>Array(8).fill(0)),maxVal=Math.max(1,Number(cov?.gridMax||0));
    const cells=[];
    for(let row=7;row>=0;row--){
      for(let col=0;col<8;col++){
        const count=Number(grid[row]?.[col]||0),ratio=count>0?Math.max(0.16,Math.min(1,count/maxVal)):0;
        const bg=count>0?`rgba(56, 189, 248, ${ratio.toFixed(2)})`:'rgba(30, 41, 59, 0.72)';
        cells.push(`<div class="workspace-heatmap-cell" style="background:${bg}" title="网格 (${col + 1}, ${row + 1})：${count} 个采样点"></div>`);
      }
    }
    const labels=Array.isArray(cov?.axisLabels)&&cov.axisLabels.length>=2?cov.axisLabels:['PC1','PC2'];
    const modeLabel=cov?.projectionMode==='eef_xy'?'末端 XY 投影':'SVD-PCA 2D 投影';
    return `<div class="workspace-heatmap-card"><div class="workspace-heatmap-head"><b>8×8 工作空间覆盖热力图</b><span>${escapeHtml(modeLabel)} · ${escapeHtml(labels[0])} / ${escapeHtml(labels[1])}</span></div><div class="workspace-heatmap-grid" aria-label="8×8 工作空间覆盖热力图">${cells.join('')}</div><div class="workspace-heatmap-meta"><span>覆盖格 ${Number(cov?.occupiedCells||0)}/64（${Number(cov?.gridCoveragePct||0)}%）</span><span>空间熵 ${Number(cov?.spatialEntropyScore||0)}</span><span>Top-2 热点 ${Number(cov?.top2CellConcentrationPct||0)}%${cov?.hotspotFlagged?' · 偏集中':''}</span></div></div>`;
  }
  function renderBundleDiagnosticsMarkup(data){
    const triage=data?.outcomeTriage||{},conflicts=data?.actionConflicts||{},cov=data?.workspaceCoverage||{},div=data?.diversitySelection||{};
    const candidates=triage.candidates||[],conflictPairs=conflicts.topConflicts||[],clusters=div.clusters||[];
    const triageHtml=candidates.length?candidates.map(item=>`<div class="triage-item"><div><b>${escapeHtml(item.assetId)}${item.episodeIndex!=null?` · EP-${String(item.episodeIndex).padStart(6,'0')}`:''}</b><small>${escapeHtml((item.reasonLabels||item.reasons||[]).join('；'))} · 时长 ${escapeHtml(item.durationS)}s · 置信度 ${Math.round(Number(item.confidence||0)*100)}%</small></div><button class="btn" type="button" data-diag-open-asset="${escapeHtml(item.assetId)}">查看</button></div>`).join(''):'<div class="empty-inline" style="padding:12px">未检出明显异常早停、抓空、尾段重抓或终点离群轨迹</div>';
    const conflictHtml=conflictPairs.length?conflictPairs.slice(0,8).map(item=>`<div class="conflict-item"><div><b>${escapeHtml(item.assetA)} ↔ ${escapeHtml(item.assetB)}</b><small>帧 #${item.frameA} / #${item.frameB} · 余弦相似度 ${item.cosineSim} · 状态距离 ${item.stateDist}</small></div><span class="physics-badge bad">反向冲突</span></div>`).join(''):'<div class="empty-inline" style="padding:12px">未发现同状态反向动作冲突（已检锚点 '+(conflicts.checkedAnchors||0)+' 个）</div>';
    const dupHtml=clusters.length?`<div class="diag-subcard"><div class="diag-subcard-title"><span>近似重复轨迹簇（多样性引导去重）</span><small>按综合质检分推荐保留最优代表</small></div><div class="conflict-list">${clusters.slice(0,6).map(c=>`<div class="conflict-item"><div><b>推荐保留：${escapeHtml(c.recommendedKeepAssetId)}（${c.recommendedKeepScore??'--'} 分）</b><small>簇规模 ${c.size} 条 · 建议核查冗余：${escapeHtml((c.redundantAssetIds||[]).join('、'))}</small></div><span class="physics-badge info">重复簇</span></div>`).join('')}</div></div>`:'';
    return `<div class="batch-diag-kpis">
      <div class="batch-diag-kpi"><span>成败初筛健康率</span><b class="${triage.suspectedFailureCount?'warn':'good'}">${Number(triage.completionRatePct??100)}%</b><small>疑似失败置顶 ${Number(triage.suspectedFailureCount||0)} / ${Number(triage.evaluatedEpisodes||0)} 条</small></div>
      <div class="batch-diag-kpi"><span>多模态动作冲突</span><b class="${conflicts.flagged?'bad':'good'}">${Number(conflicts.conflictPairCount||0)} 对</b><small>冲突率 ${Number(conflicts.conflictRatePct||0)}% · 锚点 ${Number(conflicts.checkedAnchors||0)}</small></div>
      <div class="batch-diag-kpi"><span>工作空间覆盖率</span><b class="${cov.hotspotFlagged?'warn':'good'}">${Number(cov.gridCoveragePct||0)}%</b><small>空间熵 ${Number(cov.spatialEntropyScore||0)} / 100 · ${cov.hotspotFlagged?'热点偏集中':'分布均衡'}</small></div>
      <div class="batch-diag-kpi"><span>轨迹多样性得分</span><b class="${Number(div.diversityScore??100)<80?'warn':'good'}">${Number(div.diversityScore??100)}</b><small>近似重复簇 ${Number(div.duplicateClusterCount||0)} 个 · 冗余 ${Number(div.redundantEpisodeCount||0)} 条</small></div>
    </div>
    <div class="batch-diag-grid">
      ${renderWorkspaceHeatmapMarkup(cov)}
      <div class="diag-detail-col">
        <div class="diag-subcard"><div class="diag-subcard-title"><span>Layer-3 运动学成败初筛置顶</span><small>仅置顶提示人工 2 秒复核，绝不静默删数据</small></div><div class="triage-list">${triageHtml}</div></div>
        <div class="diag-subcard"><div class="diag-subcard-title"><span>Layer-4 状态–动作多模态冲突</span><small>防范同画面反向示教导致 BC/ACT 均值撞障</small></div><div class="conflict-list">${conflictHtml}</div></div>
        ${dupHtml}
      </div>
    </div>`;
  }
  async function loadBundleDiagnostics(bundleId,force=false){
    const body=document.getElementById('batchDiagnosticsBody'),button=document.getElementById('workflowRunDiagnostics'),pill=document.getElementById('workflowRecipePill');
    if(!bundleId||!body)return;
    if(pill){
      rawFetch(`/api/bundles/${encodeURIComponent(bundleId)}/recipe`,{cache:'no-store'}).then(r=>r.json()).then(d=>{
        if(d?.ok){const count=Object.keys(d.recipe?.episodes||{}).length;pill.textContent=count?`已配 ${count} 条可逆修片配方`:'未配置修片配方';pill.className=`physics-badge ${count?'info':''}`}
      }).catch(()=>{});
    }
    if(!force&&bundleDiagnosticsUiCache.has(bundleId)){body.innerHTML=renderBundleDiagnosticsMarkup(bundleDiagnosticsUiCache.get(bundleId));bindDiagnosticsActions(body);return}
    if(button){button.disabled=true;button.textContent='诊断分析中…'}
    body.innerHTML='<div class="signal-loading">正在执行批次级运动学成败初筛、动作冲突与 8×8 工作空间覆盖计算…</div>';
    try{
      const response=await rawFetch(`/api/bundles/${encodeURIComponent(bundleId)}/diagnostics`,{cache:'no-store'}),data=await response.json();
      if(!response.ok||data.ok!==true)throw new Error(data.error||'批次诊断失败');
      bundleDiagnosticsUiCache.set(bundleId,data);
      body.innerHTML=renderBundleDiagnosticsMarkup(data);
      bindDiagnosticsActions(body);
    }catch(error){
      body.innerHTML=`<div class="signal-error">批次诊断暂不可用：${escapeHtml(error.message)}</div>`;
    }finally{
      if(button){button.disabled=false;button.textContent='运行批次诊断'}
    }
  }
  function bindDiagnosticsActions(container){
    container.querySelectorAll('[data-diag-open-asset]').forEach(btn=>btn.onclick=()=>{
      const targetId=btn.dataset.diagOpenAsset,ep=getEpisodes().find(item=>item.assetId===targetId);
      if(ep)openEpisode(ep.id);else showToast('未在当前 Episode 列表中找到该资产，请前往资产页查看');
    });
  }
  function workflowTemplate(){
    const snapshot=qualityHealthSnapshot(),packages=packageHealthRows(snapshot),selected=packages.find(item=>item.id===activeWorkflowBundleId)||packages[0];
    activeWorkflowBundleId=selected?.id||'';
    const assets=selected?.files||[],ids=new Set(assets.map(asset=>asset.id)),issues=snapshot.openIssues.filter(issue=>ids.has(issue.assetId)),groups=annotationGroupsLocal().filter(group=>group.bundleIds?.includes(selected?.id)||group.key===selected?.id||group.key===`BUNDLE:${selected?.id}`||assets.some(asset=>asset.taskId&&group.key===`TASK:${asset.taskId}`));
    const episodes=assets.filter(isLogicalEpisodeAsset);
    const annotations=extRead('embodiedAnnotations',[]).filter(annotation=>episodes.some(asset=>asset.id===annotation.assetId));
    const checked=assets.length>0&&assets.every(asset=>asset.lastQcAt&&asset.inspection?.production?.sha256===asset.serverFile?.sha256),passed=checked&&assets.every(asset=>asset.status==='已通过'),filled=episodes.length>0&&annotations.length===episodes.length&&annotations.every(annotation=>String(annotation.instruction||'').trim()),reviewed=episodes.length>0&&episodes.every(asset=>annotationGroupApproved(asset)),accepted=selected?.status==='已验收'||selected?.status==='已归档';
    const exportsList=extRead('embodiedExports',[]),output=exportsList.find(job=>job.batchId===selected?.id||(job.batchIds||[]).includes(selected?.id)),delivered=Object.values(output?.conversions||{}).some(value=>value.ok&&value.current!==false&&value.independentVerification?.ok),blocked=selected?bundleBlockers(selected):['请导入一个数据集总文件夹'];
    const stages=[
      {key:'import',label:'导入数据',done:assets.length>0&&assets.every(asset=>asset.serverFile),detail:`${assets.filter(asset=>asset.serverFile).length}/${assets.length} 个文件已入库`,action:'import'},
      {key:'quality',label:'自动质检',done:passed,detail:checked?(passed?'当前文件检查通过':'检查已执行，数据仍需处理'):'检查结构、轨迹与视频',action:'quality'},
      {key:'issues',label:'问题处理',done:checked&&issues.length===0,detail:`${issues.length} 项未关闭问题`,action:'issues'},
      {key:'annotate',label:'标注与审核',done:reviewed,detail:reviewed?'当前任务指令审核通过':filled?'待提交或审核':'维护统一标准并批量送审',action:'annotate'},
      {key:'accept',label:'批次验收',done:accepted,detail:selected?.status||'等待门禁满足',action:'accept'},
      {key:'deliver',label:'转换与交付',done:delivered,detail:delivered?'存在当前有效的独立校验产物':'选择格式、独立校验、下载',action:'exports'}
    ];
    const next=!assets.length?stages[0]:!checked?stages[1]:issues.length?stages[2]:!reviewed?stages[3]:!passed?stages[1]:!accepted?stages[4]:stages[5];
    const actions={import:'导入总文件夹',quality:'执行完整质检',issues:'定位并处理问题',annotate:'进入标注与审核',accept:selected?.status==='待验收'?'签署批次验收':'提交批次验收',exports:'转换与交付'};
    const latestQc=extRead('embodiedQcBatches',[]).find(batch=>batch.targetIds?.some(id=>ids.has(id)));
    return `<section class="panel production-workbench"><div class="panel-head"><div><div class="panel-title">生产批次工作台</div><div class="panel-sub">按批次推进；标注与审核在同一工作台完成，完成检查不等于数据合格。</div></div><button class="btn" id="workflowRefresh">刷新状态</button></div><div class="workflow-toolbar"><label for="workflowBatchSelect">当前批次</label><select class="select" id="workflowBatchSelect">${packages.length?packages.map(item=>`<option value="${escapeHtml(item.id)}"${item.id===selected?.id?' selected':''}>${escapeHtml(item.name)} · ${escapeHtml(item.status)}</option>`).join(''):'<option value="">暂无批次，请导入</option>'}</select></div>
      <div class="production-summary"><div><span>文件</span><b>${assets.length}</b></div><div><span>Episode</span><b>${episodes.length}</b></div><div><span>待处理问题</span><b>${issues.length}</b></div><div><span>标注审核</span><b>${reviewed?'已通过':filled?'待审核':'待标注'}</b></div></div>
      <div class="workflow-steps production-steps">${stages.map((stage,index)=>`<div class="workflow-step ${stage.done?'done':''} ${stage.key===next.key?'current':''}"><span class="workflow-index">${stage.done?'✓':index+1}</span><span><b>${stage.label}</b><small>${escapeHtml(stage.detail)}</small></span></div>`).join('')}</div>
      <div class="workflow-next"><div><span class="eyebrow">${next.done?'当前结果':'下一步'}</span><b>${next.label}</b><small>${escapeHtml(next.detail)}</small></div><button class="btn primary" data-workflow-action="${next.action}">${actions[next.action]}</button></div>
      <div class="batch-operation-grid"><article><h3>检查与问题</h3><p>${latestQc?`最近检查：${escapeHtml(latestQc.id)} · 通过率 ${latestQc.passRate}%`:'尚未执行完整检查'}</p>${issues.slice(0,4).map(issue=>`<button class="batch-issue-link" data-batch-issue="${escapeHtml(issue.id)}"><b>${escapeHtml(issue.metric)}</b><small>${escapeHtml(issue.relativePath||issue.assetName)} · ${escapeHtml(issue.detail)}</small></button>`).join('')}${issues.length>4?`<button class="btn" data-workflow-action="issues">查看全部 ${issues.length} 项问题</button>`:''}</article><article><h3>标注与审核</h3><p>选择任务或数据集，维护一次标准；支持自动保存、批量送审和异常处理。</p><h3>验收与交付</h3><p>${escapeHtml(selected?.status||'等待导入')} · ${blocked.length?escapeHtml(blocked.join('；')):'当前门禁已满足'}</p></article></div>
      <section class="batch-diag-panel" id="batchDiagnosticsSection"><div class="batch-diag-head"><div><h3>具身批次诊断与训练毒性看板</h3><small>Layer-3 运动学成败初筛（只置顶不删）· Layer-4 多模态动作冲突 · 8×8 工作空间覆盖热力图 · 多样性去重</small></div><div class="batch-diag-actions"><span class="physics-badge" id="workflowRecipePill">修片配方检测中</span><button class="btn" id="workflowRunDiagnostics" type="button"${selected?'':' disabled'}>运行批次诊断</button></div></div><div class="batch-diag-body" id="batchDiagnosticsBody"><div class="empty-inline" style="padding:14px">${selected?'点击“运行批次诊断”分析当前批次的成败初筛、动作冲突与空间覆盖热力图（纯只读不动原盘）。':'请先导入一个数据集批次'}</div></div></section>
      <section class="p23-card" id="workflowCollabPanel">
        <div class="p23-head"><div><h3>批次协作指派与 CPU 运动学自动切分预标</h3><small>指派主责人/标注员/复核员（联动“我的待办”与工作量对账）；支持零 GPU 成本 CPU 自动预标试跑与批量应用</small></div><div class="row-actions"><button class="btn" id="wfAutoSegDryRun" type="button"${selected?'':' disabled'}>CPU 预标试跑（不落盘）</button><button class="btn primary" id="wfAutoSegApply" type="button"${selected?'':' disabled'}>批量应用自动预标</button></div></div>
        <div class="p23-row-form">
          <div class="field"><label>主责人</label><input class="input" id="wfAssignOwner" placeholder="成员姓名" value="${escapeHtml(selected?.assignment?.primaryOwner||'')}" /></div>
          <div class="field"><label>标注/切分协作（逗号分隔）</label><input class="input" id="wfAssignAnnotators" placeholder="例如：张三, 李四" value="${escapeHtml((selected?.assignment?.annotators||[]).join(', '))}" /></div>
          <div class="field"><label>质检复核协作（逗号分隔）</label><input class="input" id="wfAssignReviewers" placeholder="例如：王五" value="${escapeHtml((selected?.assignment?.reviewers||[]).join(', '))}" /></div>
          <div class="field"><label>班次</label><select class="select" id="wfAssignShift"><option value="all">全天</option><option value="day"${selected?.assignment?.shift==='day'?' selected':''}>早班 (day)</option><option value="night"${selected?.assignment?.shift==='night'?' selected':''}>晚班 (night)</option></select></div>
          <button class="btn" id="wfAssignSave" type="button"${selected?'':' disabled'}>保存批次指派</button>
        </div>
        <div id="wfAutoSegSummary" class="ops-note" style="margin:0">选择批次后可执行 CPU 自动切分试跑，人工已保存的分段默认受保护不会被覆盖。</div>
      </section>
      <details class="production-details"><summary>V6 高级流程与未接入节点</summary><div id="batchV6Details"></div></details>
      <details class="production-details"><summary>批次证据与门禁明细</summary><p>批次：${escapeHtml(selected?.id||'--')} · 原始文件 ${assets.filter(asset=>asset.serverFile).length}/${assets.length} · 最近检查 ${escapeHtml(latestQc?.id||'未执行')} · 标注审核 ${reviewed?'已通过':'未通过'} · 当前交付 ${escapeHtml(output?.id||'未建立')}</p><p>证据通过后台任务持久保存，刷新或断网不会清空任务。检查失败和未接入能力会保留明确状态。</p></details></section>`;
  }
  async function workflowQc(){const snapshot=qualityHealthSnapshot(),packages=packageHealthRows(snapshot),selected=packages.find(item=>item.id===activeWorkflowBundleId),targets=selected?.files||[],ids=targets.filter(item=>item.serverFile).map(item=>item.id),uploadPending=targets.filter(item=>!item.serverFile).length;if(!targets.length){showToast('请先导入一个生产批次');return}if(uploadPending){showToast(`原始文件仍有 ${uploadPending} 个未上传完成，完成后才能进入质检`);return}if(!ids.length){showToast('当前批次已全部执行质检；可重新质检来验证修复结果');return}try{const batch=await createQcBatch('当前生产批次','标准质检','全部模型',ids);if(batch){await syncServerState();moduleTemplates.workflow=workflowTemplate();showPage('workflow');showToast(`当前批次质检完成：通过率 ${batch.passRate}%，发现 ${batch.issueCount} 个问题`)} }catch(error){showToast(error.message)}}
  async function workflowDeepCheck(){const snapshot=qualityHealthSnapshot(),item=packageHealthRows(snapshot).find(row=>row.id===activeWorkflowBundleId),deep=snapshot.openIssues.filter(issue=>item?.files.some(asset=>asset.id===issue.assetId)&&issue.metric==='语义深度解析'),assetIds=[...new Set(deep.map(issue=>issue.assetId))];if(!assetIds.length){showToast('当前批次没有待执行的 LeRobot 深度校验');return}const button=document.getElementById('workflowDeepCheck');if(button)button.disabled=true;try{const response=await fetch('/api/assets/lerobot-deep-check',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({assetIds,template:'标准质检'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'LeRobot 深度校验失败');if(data.assets)saveAssets(data.assets);extWrite('embodiedIssues',data.issues||[]);if(data.batch)extWrite('embodiedQcBatches',[data.batch,...extRead('embodiedQcBatches',[]).filter(row=>row.id!==data.batch.id)].slice(0,100));extWrite('embodiedRuns',data.runs||extRead('embodiedRuns',[]));await syncServerState();moduleTemplates.workflow=workflowTemplate();showPage('workflow');const pluginSummary=(data.embodied||[]).map(report=>`${report.detection?.format||'dataset'} ${report.info?.episodes??'?'} Episode · ${report.validation?.score??'?'} 分`).join('；');showToast(`深度校验完成：解析 ${assetIds.length} 个 Parquet${pluginSummary?`；Embodied Data：${pluginSummary}`:''}，当前仍有 ${(data.issues||[]).filter(issue=>deep.some(item=>item.id===issue.id)).length} 条相关问题`)}catch(error){showToast(error.message)}finally{if(button)button.disabled=false}}
  async function workflowAcceptance(){const snapshot=qualityHealthSnapshot(),item=packageHealthRows(snapshot).find(row=>row.id===activeWorkflowBundleId);if(!item){showToast('请先选择一个已导入的数据包');return}if(['已验收','已归档'].includes(item.status)){showToast(`批次${item.status}，不能重复变更。下一步请进入 LeRobot 格式转换`);return}const next=item.status==='可提交验收'?'待验收':item.status==='待验收'?'已验收':'';if(!next){showToast(`当前批次状态为“${item.status}”，尚不能提交或签署验收`);return}if(next==='待验收'&&!item.ready){showToast(`当前批次尚未达到验收门禁：${bundleBlockers(item).join('；')}`);return}if(next==='已验收'&&authUser?.role!=='数据治理负责人'){showToast('只有数据治理负责人可以签署批次验收');return}try{const response=await fetch('/api/bundles/status',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:item.id,status:next,note:next==='已验收'?'生产批次工作台签署验收':'生产批次工作台提交验收'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'批次验收状态更新失败');extWrite('embodiedBundles',data.bundles||[]);await syncServerState();moduleTemplates.workflow=workflowTemplate();showPage('workflow');showToast(next==='已验收'?'批次验收已签署，下一步进入 LeRobot 格式转换':'批次已提交验收，等待负责人签署')}catch(error){showToast(error.message)}}
  async function workflowExport(){const snapshot=qualityHealthSnapshot(),item=packageHealthRows(snapshot).find(row=>row.id===activeWorkflowBundleId),name=`${item?.name||'Embodied-Quality'}-交付-${new Date().toISOString().slice(0,10)}`,assetIds=item?.files.map(asset=>asset.id);try{const response=await fetch('/api/exports',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,assetIds,format:'LeRobot',contents:['原始文件','质量报告','标注清单'],user:authUser?.name||'当前用户'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'交付清单生成失败');extWrite('embodiedExports',data.exports||[]);await syncServerState();moduleTemplates.workflow=workflowTemplate();showPage('workflow');showToast(`当前批次交付 Manifest 已生成：${data.job.id}`)}catch(error){showToast(error.message)}}
  function bindWorkflow(){
    const acceptanceRow=packageHealthRows(qualityHealthSnapshot()).find(item=>item.id===activeWorkflowBundleId),acceptanceLocked=Boolean(acceptanceRow&&['已验收','已归档'].includes(acceptanceRow.status)),acceptanceDenied=Boolean(acceptanceRow&&acceptanceRow.status==='待验收'&&authUser?.role!=='数据治理负责人'),acceptanceBlocked=Boolean(acceptanceRow&&acceptanceRow.status==='可提交验收'&&!acceptanceRow.ready);
    document.querySelectorAll('[data-workflow-action="accept"]').forEach(button=>{button.disabled=acceptanceLocked||acceptanceDenied||acceptanceBlocked;button.title=acceptanceLocked?`批次已${acceptanceRow?.status}，不能重复变更` : acceptanceDenied?'只有数据治理负责人可以签署批次验收' : acceptanceBlocked?'批次门禁尚未满足':'执行当前批次验收动作'});
    const nextPrimary=document.querySelector('.workflow-next .btn.primary');if(nextPrimary&&!acceptanceLocked&&['convert','deliver','exports'].includes(nextPrimary.dataset.workflowAction)){nextPrimary.disabled=true;nextPrimary.title='请先完成批次验收'}
    const v6Workflow=extRead('embodiedV6Workflows',{})[activeWorkflowBundleId],details=document.getElementById('batchV6Details');if(v6Workflow&&details)details.innerHTML=v6WorkflowMarkup(v6Workflow);
    document.querySelectorAll('[data-v6-action]').forEach(button=>button.onclick=()=>{const page=button.dataset.v6Action,nav=document.querySelector(`.nav button[data-page="${page}"]`);if(nav)navigate(page,nav);else showToast('该节点尚未接入独立操作页面')});
    const select=document.getElementById('workflowBatchSelect');if(select)select.onchange=()=>{activeWorkflowBundleId=select.value;moduleTemplates.workflow=workflowTemplate();showPage('workflow')};
    document.querySelectorAll('[data-workflow-action]').forEach(button=>button.onclick=async()=>{const key=button.dataset.workflowAction;button.disabled=true;try{if(key==='import'){startImportWizard();return}if(key==='clean'||key==='quality'||key==='qc'){await workflowQc();return}if(key==='select'||key==='assets'){navigate('assets',document.querySelector('.nav button[data-page="assets"]'));return}if(key==='annotate'||key==='review'||key==='annotation'){const batchAsset=getAssets().find(asset=>asset.bundleId===activeWorkflowBundleId&&asset.bundleRole==='trajectory');if(batchAsset)activeAnnotationGroupKey=batchAsset.taskId?`TASK:${batchAsset.taskId}`:activeWorkflowBundleId;navigate('annotation',document.querySelector('.nav button[data-page="annotation"]'));return}if(key==='convert'||key==='deliver'||key==='exports'){activeExportBundleId=activeWorkflowBundleId;navigate('exports',document.querySelector('.nav button[data-page="exports"]'));return}if(key==='accept'){await workflowAcceptance();return}navigate('issues',document.querySelector('.nav button[data-page="issues"]'))}finally{button.disabled=false}});
    const refresh=document.getElementById('workflowRefresh');if(refresh)refresh.onclick=async()=>{refresh.disabled=true;await syncServerState();moduleTemplates.workflow=workflowTemplate();showPage('workflow');showToast('批次状态已从服务端刷新');refresh.disabled=false};
    const recheck=document.getElementById('workflowRecheckIssues');if(recheck)recheck.onclick=async()=>{const snapshot=qualityHealthSnapshot(),selected=packageHealthRows(snapshot).find(row=>row.id===activeWorkflowBundleId),ids=snapshot.openIssues.filter(issue=>selected?.files.some(asset=>asset.id===issue.assetId)).map(issue=>issue.id);if(!ids.length)return;await recheckIssues(ids,recheck);await syncServerState();moduleTemplates.workflow=workflowTemplate();showPage('workflow')};
    document.querySelectorAll('[data-batch-issue]').forEach(button=>button.onclick=()=>openIssueEditor(button.dataset.batchIssue));
    const deepCheck=document.getElementById('workflowDeepCheck');if(deepCheck)deepCheck.onclick=workflowDeepCheck;
    const diagBtn=document.getElementById('workflowRunDiagnostics');if(diagBtn&&activeWorkflowBundleId){diagBtn.onclick=()=>loadBundleDiagnostics(activeWorkflowBundleId,true);if(bundleDiagnosticsUiCache.has(activeWorkflowBundleId))loadBundleDiagnostics(activeWorkflowBundleId,false);else{const pill=document.getElementById('workflowRecipePill');if(pill)rawFetch(`/api/bundles/${encodeURIComponent(activeWorkflowBundleId)}/recipe`,{cache:'no-store'}).then(r=>r.json()).then(d=>{if(d?.ok){const count=Object.keys(d.recipe?.episodes||{}).length;pill.textContent=count?`已配 ${count} 条可逆修片配方`:'未配置修片配方';pill.className=`physics-badge ${count?'info':''}`}}).catch(()=>{})}}
    const assignSave=document.getElementById('wfAssignSave');
    if(assignSave&&activeWorkflowBundleId){
      assignSave.onclick=async()=>{
        assignSave.disabled=true;
        try{
          const payload={primaryOwner:document.getElementById('wfAssignOwner')?.value.trim()||'',annotators:document.getElementById('wfAssignAnnotators')?.value||'',reviewers:document.getElementById('wfAssignReviewers')?.value||'',shift:document.getElementById('wfAssignShift')?.value||'all'};
          const resp=await rawFetch(`/api/bundles/${encodeURIComponent(activeWorkflowBundleId)}/assign`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}),data=await resp.json();
          if(!resp.ok||data.ok!==true)throw new Error(data.error||'保存指派失败');
          showToast('批次协作指派已保存，已同步到成员待办与工作量对账');
        }catch(error){showToast(error.message)}finally{assignSave.disabled=false}
      };
    }
    const runBatchAutoSeg=async dryRun=>{
      if(!activeWorkflowBundleId)return;
      const btn=document.getElementById(dryRun?'wfAutoSegDryRun':'wfAutoSegApply'),box=document.getElementById('wfAutoSegSummary');
      if(btn)btn.disabled=true;
      if(box)box.textContent=dryRun?'正在运行全批 CPU 运动学自动切分试跑（只读不写入）…':'正在批量应用 CPU 自动切分预标（保留人工确认分段）…';
      try{
        const resp=await rawFetch(`/api/bundles/${encodeURIComponent(activeWorkflowBundleId)}/auto-segment`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({dryRun,overwrite:false})}),data=await resp.json();
        if(!resp.ok||data.ok!==true)throw new Error(data.error||'CPU 自动预标失败');
        const totalSegs=(data.results||[]).reduce((sum,r)=>sum+(r.segments?.length||0),0);
        if(box)box.textContent=dryRun?`试跑完成（未落盘）：分析 ${(data.results||[]).length} 条 Episode，建议生成 ${totalSegs} 个时间轴片段；确认满意后可点击“批量应用自动预标”。`:`批量预标已应用：写入 ${data.appliedCount} 条 Episode（共 ${totalSegs} 个片段），保护跳过 ${data.skippedHumanCount} 条人工已确认记录。`;
        if(!dryRun)await syncServerState();
        showToast(dryRun?'CPU 自动切分试跑完成':'批量 CPU 自动预标已保存');
      }catch(error){if(box)box.textContent=error.message;showToast(error.message)}finally{if(btn)btn.disabled=false}
    };
    document.getElementById('wfAutoSegDryRun')?.addEventListener('click',()=>runBatchAutoSeg(true));
    document.getElementById('wfAutoSegApply')?.addEventListener('click',()=>runBatchAutoSeg(false));
  }
  const selectedEpisodeAssetIds=new Set();
  function qualityTierBadge(tier){
    if(tier==='S')return '[span class="tier-pill tier-s"]通过 S · 精选[/span]';
    if(tier==='A')return '[span class="tier-pill tier-a"]通过 A[/span]';
    if(tier==='fail')return '[span class="tier-pill tier-fail"]不通过[/span]';
    return '[span class="tier-pill tier-none"]未定级[/span]';
  }
  function episodeTemplate(){const episodes=getEpisodes(),playable=episodes.filter(item=>item.previewStatus==='ready').length,tierS=episodes.filter(item=>item.qualityTier==='S').length,tierA=episodes.filter(item=>item.qualityTier==='A').length,blocked=episodes.filter(item=>item.status!=='已通过'||item.qualityTier==='fail').length;return m(`
    [div class="ext-kpis"]
      [div class="ext-kpi"][span]已登记 Episode[/span][b]${episodes.length}[/b][small]已排除演示资产[/small][/div]
      [div class="ext-kpi"][span]可播放预览[/span][b id="episodePlayableKpi"]${playable}[/b][small]四路 HDF5 或原始视频已就绪[/small][/div]
      [div class="ext-kpi"][span]人工评级 S / A[/span][b]${tierS} / ${tierA}[/b][small]精选 S 级与普通 A 级已复核[/small][/div]
      [div class="ext-kpi"][span]门禁拦截 / 不通过[/span][b]${blocked}[/b][small]待补传、存在高优问题或人工判不通过[/small][/div]
    [/div]
    [div class="ops-note" id="assetPaginationNotice" style="margin:12px 0"]资产分页状态加载中[/div]
    [section class="panel"]
      [div class="panel-head"][div][div class="panel-title"]Episode 与轨迹浏览（键盘加速质检工作台）[/div][div class="panel-sub"]点开任意 Episode 可使用快捷键（A/D 帧步进、I/O 设分段、S/F/N/T/X 标类型、P/Shift+P 定级 A/S、Enter 下一条）[/div][/div][div class="row-actions"][button class="btn" id="generateAllPreviews"][i data-lucide="images"][/i]生成全部预览[/button][button class="btn primary" id="runQcBtn"][i data-lucide="play-circle"][/i]运行批量质检[/button][/div][/div]
      [div class="ext-toolbar"]
        [div class="search"][i data-lucide="search"][/i][input id="episodeSearch" placeholder="搜索 Episode、场景或任务" /][/div]
        [select class="filter-select" id="episodeType"][option value="all"]全部类型[/option][option]UMI[/option][option]EGO[/option][option]遥操[/option][/select]
        [select class="filter-select" id="episodeStatus"][option value="all"]全部状态[/option][option]已通过[/option][option]待深检[/option][option]待补传[/option][option]问题[/option][option]待质检[/option][/select]
        [select class="filter-select" id="episodeTier"][option value="all"]全部评级[/option][option value="ungraded"]未定级[/option][option value="S"]通过 S（精选）[/option][option value="A"]通过 A（普通）[/option][option value="fail"]不通过[/option][/select]
        [span class="spacer"][/span][button class="btn filter-clear" id="episodeClearFilters" type="button" hidden][i data-lucide="filter-x"][/i]清除筛选 [span class="count"]0[/span][/button][button class="btn" id="episodeExport"][i data-lucide="download"][/i]导出筛选结果[/button]
      [/div]
      [div class="wb-batch-bar" id="episodeBatchTierBar" hidden]
        [span id="episodeBatchSelectedText"]已选 0 条 Episode[/span]
        [button class="btn" type="button" data-batch-tier="S"]批量通过 S（精选）[/button]
        [button class="btn" type="button" data-batch-tier="A"]批量通过 A[/button]
        [button class="btn" type="button" data-batch-tier="fail"]批量标为不通过[/button]
        [button class="btn" type="button" data-batch-tier=""]清除评级[/button]
      [/div]
      [div class="table-scroll"][table class="module-table ext-table"][thead][tr][th style="width:32px"][input type="checkbox" id="episodeSelectAll" aria-label="全选当前筛选 Episode" /][/th][th]Episode[/th][th]预览[/th][th]类型[/th][th]场景 / 任务[/th][th]时长 / 帧数[/th][th]质量分[/th][th]人工评级 / 分段[/th][th]状态[/th][/tr][/thead][tbody id="episodeRows"][/tbody][/table][/div]
    [/section]`)}
  function getFilteredEpisodes(){
    const query=(document.getElementById('episodeSearch')?.value||'').toLowerCase(),type=document.getElementById('episodeType')?.value||'all',status=document.getElementById('episodeStatus')?.value||'all',tier=document.getElementById('episodeTier')?.value||'all';
    return getEpisodes().filter(ep=>(type==='all'||ep.type===type)&&(status==='all'||ep.status===status)&&(tier==='all'||(tier==='ungraded'?!ep.qualityTier:ep.qualityTier===tier))&&(`${ep.id} ${ep.scene} ${ep.task}`.toLowerCase().includes(query)));
  }
  function syncBatchTierBar(){
    const bar=document.getElementById('episodeBatchTierBar'),text=document.getElementById('episodeBatchSelectedText');
    if(!bar)return;
    bar.hidden=selectedEpisodeAssetIds.size===0;
    if(text)text.textContent=`已选 ${selectedEpisodeAssetIds.size} 条 Episode`;
  }
  function renderEpisodeRows(){
    const body=document.getElementById('episodeRows');if(!body)return;
    const query=(document.getElementById('episodeSearch')?.value||'').toLowerCase(),type=document.getElementById('episodeType')?.value||'all',status=document.getElementById('episodeStatus')?.value||'all',tier=document.getElementById('episodeTier')?.value||'all';
    const rows=getFilteredEpisodes();
    const activeFilterCount=[Boolean(query),type!=='all',status!=='all',tier!=='all'].filter(Boolean).length,notice=document.getElementById('assetPaginationNotice'),clear=document.getElementById('episodeClearFilters');if(notice)notice.innerHTML=`当前已加载 ${getAssets().length}/${assetPageMeta.total} 个资产${assetPageMeta.hasMore?'；更早资产可按需分页加载':'；全部资产已加载'}<span class="pagination-result"> · 当前筛选 ${rows.length} 条 Episode</span>`;if(clear){clear.hidden=!activeFilterCount;const badge=clear.querySelector('.count');if(badge)badge.textContent=String(activeFilterCount)}
    body.innerHTML=rows.length?rows.map(ep=>m(`[tr data-id="${escapeHtml(ep.id)}"][td][input type="checkbox" data-ep-select="${escapeHtml(ep.assetId)}"${selectedEpisodeAssetIds.has(ep.assetId)?' checked':''} /][/td][td]${escapeHtml(ep.id)}[/td][td]${episodePreviewAction(ep)}[/td][td]${typeBadge(ep.type)}[/td][td][b]${escapeHtml(ep.scene)}[/b][br][small]${escapeHtml(ep.task)}[/small][/td][td]${ep.duration}[br][small]${escapeHtml(ep.frames)} 帧[/small][/td][td][span class="quality-score ${scoreClass(ep.score)}"]${ep.score?ep.score.toFixed(1):'--'}[/span][/td][td]${qualityTierBadge(ep.qualityTier)}${ep.segments?.length?`[span class="seg-count-badge"]${ep.segments.length} 段[/span]`:''}[/td][td]${statusBadge(ep.status)}[/td][/tr]`)).join(''):m('[tr][td colspan="9"][div class="empty-inline"]没有符合条件的 Episode[/div][/td][/tr]');
    body.querySelectorAll('tr[data-id]').forEach(row=>row.onclick=()=>openEpisode(row.dataset.id));
    body.querySelectorAll('[data-ep-select]').forEach(box=>box.onclick=event=>{event.stopPropagation();if(box.checked)selectedEpisodeAssetIds.add(box.dataset.epSelect);else selectedEpisodeAssetIds.delete(box.dataset.epSelect);syncBatchTierBar()});
    body.querySelectorAll('[data-episode-preview]').forEach(button=>button.onclick=event=>{event.stopPropagation();const action=button.dataset.episodePreview,id=button.dataset.assetId;if(action==='play')openEpisode(button.dataset.episodeId);else requestEpisodePreview(id,true)});
    syncBatchTierBar();
  }
  function episodePreviewAction(ep){const asset=getAssets().find(item=>item.id===ep.assetId),state=episodePreviewStates.get(ep.assetId),status=state?.status||ep.previewStatus;if(ep.externalVideo)return m(`[button class="btn episode-preview-button" data-episode-preview="play" data-episode-id="${escapeHtml(ep.id)}"][i data-lucide="play"][/i]播放[/button]`);if(!ep.generatedPreview)return '--';if(status==='ready')return m(`[button class="btn episode-preview-button" data-episode-preview="play" data-episode-id="${escapeHtml(ep.id)}"][i data-lucide="play"][/i]播放[/button]`);if(['queued','running'].includes(status)){const pct=state?.total?Math.round(Number(state.completed||0)/Number(state.total)*100):0;return m(`[span class="status medium"]${status==='queued'?'排队':'生成中'} ${pct}%[/span]`)}if(status==='failed')return m(`[button class="btn episode-preview-button" data-episode-preview="generate" data-asset-id="${escapeHtml(ep.assetId)}"][i data-lucide="refresh-cw"][/i]重试[/button]`);return m(`[button class="btn episode-preview-button" data-episode-preview="generate" data-asset-id="${escapeHtml(ep.assetId)}"][i data-lucide="images"][/i]生成[/button]`)}
  function bindEpisodes(){
    selectedEpisodeAssetIds.clear();
    renderEpisodeRows();
    ['episodeSearch','episodeType','episodeStatus','episodeTier'].forEach(id=>document.getElementById(id)?.addEventListener(id==='episodeSearch'?'input':'change',renderEpisodeRows));
    const clear=document.getElementById('episodeClearFilters');if(clear)clear.onclick=()=>{const search=document.getElementById('episodeSearch');if(search)search.value='';['episodeType','episodeStatus','episodeTier'].forEach(id=>{const node=document.getElementById(id);if(node)node.value='all'});renderEpisodeRows()};
    const selectAll=document.getElementById('episodeSelectAll');if(selectAll)selectAll.onchange=()=>{const visibleRows=getFilteredEpisodes();if(selectAll.checked)visibleRows.forEach(ep=>selectedEpisodeAssetIds.add(ep.assetId));else visibleRows.forEach(ep=>selectedEpisodeAssetIds.delete(ep.assetId));renderEpisodeRows()};
    document.querySelectorAll('[data-batch-tier]').forEach(button=>button.onclick=async()=>{
      const ids=[...selectedEpisodeAssetIds];if(!ids.length)return;
      const tier=button.dataset.batchTier||null;button.disabled=true;
      try{
        const resp=await rawFetch('/api/episodes/qc-tier-batch',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({assetIds:ids,tier})}),data=await resp.json();
        if(!resp.ok||data.ok!==true)throw new Error(data.error||'批量定级失败');
        const byId=new Map((data.updated||[]).map(item=>[item.id,item]));
        const nextAssets=getAssets().map(asset=>byId.has(asset.id)?{...asset,...byId.get(asset.id)}:asset);
        saveAssets(nextAssets);selectedEpisodeAssetIds.clear();if(selectAll)selectAll.checked=false;renderEpisodeRows();
        showToast(`已将 ${data.count} 条 Episode 设为 ${tier||'未定级'}`);
      }catch(error){showToast(error.message)}finally{button.disabled=false}
    });
    document.getElementById('runQcBtn').onclick=runQualityChecks;
    document.getElementById('generateAllPreviews').onclick=async event=>{const button=event.currentTarget;button.disabled=true;try{for(const asset of getAssets().filter(asset=>isSequenceAsset(asset)||isUmiSessionAsset(asset))){if(episodePreviewStates.get(asset.id)?.status!=='ready')await requestEpisodePreview(asset.id,false)}showToast('尚未生成的 Episode 已加入预览队列')}finally{button.disabled=false}};
    document.getElementById('episodeExport').onclick=()=>downloadCsv('episode-filter.csv',getFilteredEpisodes().map(ep=>({Episode:ep.id,类型:ep.type,场景:ep.scene,任务:ep.task,时长:ep.duration,帧数:ep.frames,预览:ep.previewStatus,质量分:ep.score,人工评级:ep.qualityTier||'未定级',分段数:ep.segments?.length||0,状态:ep.status})));
    refreshEpisodePreviewStates(true);
  }
  function evalAsset(){throw new Error('本地模拟质检已停用，请使用服务端证据型质检')}
  function qcTargets(scope,model,targetIds){
    let list=getAssets();
    if(Array.isArray(targetIds))list=list.filter(asset=>targetIds.includes(asset.id));
    if(scope==='待质检数据')list=list.filter(asset=>asset.type!=='待确认'&&(!asset.score||asset.status==='待质检'));
    if(scope==='UMI 数据'||scope==='EGO 数据'||scope==='遥操 数据'){const want=scope.split(' ')[0];list=list.filter(asset=>asset.type===want)}
    if(scope==='未关联模型的数据')list=list.filter(asset=>!asset.model||asset.model==='未关联');
    if(model&&model!=='全部模型')list=list.filter(asset=>asset.model===model);
    return list;
  }
  async function createQcBatch(scope,template,model,targetIds){
    const response=await fetch('/api/qc/run',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({scope,template,model,targetIds})});
    const data=await response.json();if(!response.ok)throw new Error(data.error||'服务端质检失败');
    if(!data.batch?.total)return null;
    saveAssets(data.assets||getAssets());const batches=extRead('embodiedQcBatches').filter(item=>item.id!==data.batch.id),previewJobs=data.previewJobs||[];batches.unshift(data.batch);extWrite('embodiedQcBatches',batches.slice(0,100));extWrite('embodiedRuns',data.runs||extRead('embodiedRuns',[]));extWrite('embodiedIssues',data.issues||[]);data.batch.previewJobs=previewJobs;if(previewJobs.length){previewJobs.forEach(job=>episodePreviewStates.set(job.payload.assetId,{assetId:job.payload.assetId,status:job.status,jobId:job.id,completed:Number(job.completed||0),total:Number(job.total||0),message:job.message||'等待生成预览'}));await refreshBackgroundJobs();refreshEpisodePreviewStates(true)}updateProductionIndicators();updateRulesOverview();return data.batch;
  }
  async function runQualityChecks(){
    const button=document.getElementById('runQcBtn');
    const targets=qcTargets('待质检数据','全部模型');
    if(!targets.length){showToast('当前没有待质检数据，可前往质量检测中心检测全部数据');return}
    button.disabled=true;button.textContent='正在执行质检…';
    try{const batch=await createQcBatch('待质检数据','标准质检','全部模型');if(!batch){showToast('当前没有待质检数据');return}renderEpisodeRows();showToast(`证据型质检完成：通过 ${batch.passRate}%，发现 ${batch.issueCount} 个问题${batch.previewJobs?.length?`，已排队 ${batch.previewJobs.length} 个预览任务`:''}`)}catch(error){showToast(error.message)}finally{button.disabled=false;button.innerHTML=m('[i data-lucide="play-circle"][/i]运行批量质检');lucide.createIcons()}
  }
  function episodePreviewMarkup(ep,asset,externalVideos){
    const state=episodePreviewStates.get(ep.assetId),preview=state?.preview||ep.preview,generatedPreview=isSequenceAsset(asset)||isUmiSessionAsset(asset),previewLabel=isUmiSessionAsset(asset)?'H.264 单机位':'四路同步 H.264';
    if(!generatedPreview){
      const viewRank={head:0,left:1,right:2,fourth:3},orderedVideos=[...externalVideos].sort((left,right)=>(viewRank[episodeVideoViewKey(left).toLowerCase()]??99)-(viewRank[episodeVideoViewKey(right).toLowerCase()]??99)),cards=orderedVideos.map((video,index)=>{const key=episodeVideoViewKey(video),label=episodeVideoViewLabel(video),source=video.url||`/api/assets/${encodeURIComponent(video.id)}/media`;return m(`[figure class="external-video-card" data-external-video-card] [video data-preview-video="${escapeHtml(key)}" data-preview-index="${index}" data-external-video="${escapeHtml(video.id)}" data-source="${escapeHtml(source)}" muted playsinline preload="metadata" src="${escapeHtml(source)}"][/video][figcaption][b]${escapeHtml(label)}[/b][small]${escapeHtml(key)} · ${escapeHtml(video.relativePath||video.name)}[/small][/figcaption][/figure]`)}).join('');
      return externalVideos.length?m(`[div class="episode-preview-shell external-multiview-shell"][div class="episode-preview-grid external-multiview-grid ${externalVideos.length===1?'single-view':''}" id="episodePreviewGrid"]${cards}[/div][div class="episode-preview-controls"][button class="btn" id="episodePreviewToggle" type="button" title="全部机位同步播放或暂停"][i data-lucide="play"][/i][/button][input id="episodePreviewSeek" type="range" min="0" max="0" step="0.05" value="0" aria-label="全部机位同步进度" /][span class="episode-preview-clock" id="episodePreviewClock">0:00 / 0:00[/span][/div][div class="external-video-status" id="externalVideoStatus" role="status" aria-live="polite"][span]${externalVideos.length} 路机位已放在同一画面，可统一播放和拖动进度[/span][button class="btn" id="externalVideoRetry" type="button"][i data-lucide="refresh-cw"][/i]重新连接视频[/button][/div][/div]`):m('[div class="episode-media-empty"][i data-lucide="video-off"][/i][b]未找到同编号视频[/b][small]请检查 video 文件夹与 Episode 编号[/small][/div]');
    }
    if(state?.status==='ready'&&preview?.cameras?.length){
      const videos=preview.cameras.map((camera,index)=>`[video data-preview-video="${escapeHtml(camera.id)}" data-preview-index="${index}" muted playsinline preload="metadata" src="/api/episodes/${encodeURIComponent(ep.assetId)}/preview/${escapeHtml(camera.file)}"][/video]`).join('');
      const cameraButtons=['all',...preview.cameras.map(camera=>camera.id)].map(key=>`[button data-preview-camera="${escapeHtml(key)}" class="${key==='all'?'active':''}" type="button"]${key==='all'?'四宫格':escapeHtml(key.replace('camera_','机位 '))}[/button]`).join('');
      const thumbs=['first','middle','last'].map((name,index)=>`[button data-preview-thumb="${index}" type="button" title="跳转到${index===0?'开头':index===1?'中间':'结尾'}"][img src="/api/episodes/${encodeURIComponent(ep.assetId)}/preview/${name}.jpg" alt="${name}" /][span]${index===0?'开头':index===1?'中间':'结尾'}[/span][/button]`).join('');
      return m(`[div class="episode-preview-shell"][div class="episode-preview-grid" id="episodePreviewGrid"]${videos}[/div][div class="episode-preview-controls"][button class="btn" id="episodePreviewToggle" type="button" title="播放或暂停"][i data-lucide="play"][/i][/button][input id="episodePreviewSeek" type="range" min="0" max="${Number(preview.durationSeconds||0)}" step="0.05" value="0" /][span class="episode-preview-clock" id="episodePreviewClock">0:00 / ${formatDurationSeconds(preview.durationSeconds)}[/span][/div][div class="episode-preview-cameras" id="episodePreviewCameras">${cameraButtons}[/div][div class="episode-preview-thumbs">${thumbs}[/div][/div]`);
    }
    if(['queued','running'].includes(state?.status)){
      const pct=state.total?Math.round(Number(state.completed||0)/Number(state.total)*100):0;
      return m(`[div class="episode-preview-empty"][i data-lucide="loader-circle"][/i][b]正在生成${previewLabel} 预览</b][small]${escapeHtml(state.message||'等待任务执行')} · ${pct}%</small><div class="mini-progress" style="width:220px"><i style="width:${pct}%"></i></div>[/div]`);
    }
    const failed=state?.status==='failed';
    return m(`[div class="episode-preview-empty"][i data-lucide="${failed?'circle-alert':'images'}"] [/i][b]${failed?'预览生成失败':'尚未生成 Episode 预览'}</b][small]${escapeHtml(failed?state.message:`按需生成${previewLabel} 预览，不影响原始源文件。`)}</small>[button class="btn primary" id="episodePreviewGenerate" type="button"][i data-lucide="${failed?'refresh-cw':'play'}"][/i]${failed?'重新生成':'生成预览'}[/button][/div]`);
  }
  function signalMetric(value,digits=3){return value!=null&&value!==''&&Number.isFinite(Number(value))?Number(value).toFixed(digits):'--'}
  function drawEpisodeSignalChart(canvas,payload,channel,cursorTime=0,segments=[],remedyOverlay=[]){
    if(!canvas||!channel)return;const rect=canvas.getBoundingClientRect(),ratio=Math.min(2,window.devicePixelRatio||1),width=Math.max(280,rect.width),height=Math.max(180,rect.height);canvas.width=Math.round(width*ratio);canvas.height=Math.round(height*ratio);const ctx=canvas.getContext('2d');if(!ctx)return;ctx.setTransform(ratio,0,0,ratio,0,0);ctx.clearRect(0,0,width,height);
    const left=48,right=width-14,top=18,bottom=height-25,plotWidth=right-left,plotHeight=bottom-top,state=channel.state||[],action=channel.action||[],values=[...state,...action].filter(Number.isFinite),minimum=values.length?Math.min(...values):-1,maximum=values.length?Math.max(...values):1,padding=(maximum-minimum)*.08||1,minValue=minimum-padding,maxValue=maximum+padding,times=payload.times||[],duration=times.length?Number(times[times.length-1]):0,x=index=>left+(times.length<=1?0:index/(times.length-1))*plotWidth,y=value=>bottom-((Number(value)-minValue)/(maxValue-minValue||1))*plotHeight;
    const frameCount=Math.max(1,Number(payload.frameCount||1));segments.slice(0,80).forEach((segment,index)=>{const start=Math.max(0,Math.min(duration,Number(segment.startFrame||0)/frameCount*duration)),end=Math.max(start,Math.min(duration,Number(segment.endFrame||0)/frameCount*duration)),x1=left+start/(duration||1)*plotWidth,x2=left+end/(duration||1)*plotWidth;ctx.fillStyle=index%2?'#2b4b6f22':'#5d4b8f22';ctx.fillRect(x1,top,Math.max(1,x2-x1),plotHeight);if(x2-x1>38){ctx.fillStyle='#91a6c2';ctx.fillText(String(segment.skill||'').slice(0,8),x1+4,top+12)}});
    ctx.strokeStyle='#25384d';ctx.lineWidth=1;ctx.font='10px Segoe UI';ctx.fillStyle='#8294aa';for(let index=0;index<=4;index++){const py=top+index/4*plotHeight,value=maxValue-(maxValue-minValue)*index/4;ctx.beginPath();ctx.moveTo(left,py);ctx.lineTo(right,py);ctx.stroke();ctx.fillText(signalMetric(value,2),5,py+3)};for(let index=0;index<=4;index++){const px=left+index/4*plotWidth;ctx.beginPath();ctx.moveTo(px,top);ctx.lineTo(px,bottom);ctx.strokeStyle='#182a3d';ctx.stroke();ctx.fillStyle='#8294aa';ctx.fillText(`${(duration*index/4).toFixed(1)}s`,px-12,bottom+17)}
    const drawSeries=(series,color)=>{if(!series.some(Number.isFinite))return;ctx.beginPath();ctx.strokeStyle=color;ctx.lineWidth=1.8;let active=false;series.forEach((value,index)=>{if(!Number.isFinite(value)){active=false;return}const px=x(index),py=y(value);if(!active){ctx.moveTo(px,py);active=true}else ctx.lineTo(px,py)});ctx.stroke()};drawSeries(state,'#54a0ff');drawSeries(action,'#f2a93b');
    const umiIds=['umi_x','umi_y','umi_z','umi_qx','umi_qy','umi_qz','umi_qw','umi_gripper'],dimMatch=/^joint_(\d+)$/.exec(String(channel.id||''));const chDim=dimMatch?Number(dimMatch[1]):(umiIds.includes(channel.id)?umiIds.indexOf(channel.id):null);
    if(Array.isArray(remedyOverlay)&&remedyOverlay.length&&chDim!=null){const pts=remedyOverlay.filter(pt=>Number(pt.dim)===chDim&&Number.isFinite(Number(pt.after))).sort((a,b)=>Number(a.frame)-Number(b.frame));if(pts.length){ctx.fillStyle='#22c55e';pts.forEach(pt=>{const px=left+Math.max(0,Math.min(1,Number(pt.frame)/Math.max(1,frameCount-1)))*plotWidth,py=y(Number(pt.after));ctx.beginPath();ctx.arc(px,py,3,0,Math.PI*2);ctx.fill()})}}
    if(Number.isFinite(cursorTime)&&duration>0){const px=left+Math.max(0,Math.min(1,cursorTime/duration))*plotWidth;ctx.strokeStyle='#f8fbff';ctx.globalAlpha=.72;ctx.setLineDash([4,4]);ctx.beginPath();ctx.moveTo(px,top);ctx.lineTo(px,bottom);ctx.stroke();ctx.setLineDash([]);ctx.globalAlpha=1}
  }
  function drawEpisodePoseTrajectory(canvas,payload,cursorTime=0){
    const positions=payload?.trajectory?.positions||[];if(!canvas||positions.length<2)return;const rect=canvas.getBoundingClientRect(),ratio=Math.min(2,window.devicePixelRatio||1),width=Math.max(280,rect.width),height=Math.max(150,rect.height);canvas.width=Math.round(width*ratio);canvas.height=Math.round(height*ratio);const ctx=canvas.getContext('2d');if(!ctx)return;ctx.setTransform(ratio,0,0,ratio,0,0);ctx.clearRect(0,0,width,height);const points=positions.filter(point=>Array.isArray(point)&&Number.isFinite(Number(point[0]))&&Number.isFinite(Number(point[1]))),xs=points.map(point=>Number(point[0])),ys=points.map(point=>Number(point[1])),minX=Math.min(...xs),maxX=Math.max(...xs),minY=Math.min(...ys),maxY=Math.max(...ys),padding=14,spanX=maxX-minX||1,spanY=maxY-minY||1,scale=Math.min((width-padding*2)/spanX,(height-padding*2)/spanY),offsetX=(width-spanX*scale)/2,offsetY=(height-spanY*scale)/2,x=value=>offsetX+(value-minX)*scale,y=value=>height-offsetY-(value-minY)*scale;ctx.strokeStyle='#25384d';ctx.lineWidth=1;ctx.strokeRect(padding,padding,width-padding*2,height-padding*2);ctx.beginPath();points.forEach((point,index)=>{const px=x(Number(point[0])),py=y(Number(point[1]));if(index===0)ctx.moveTo(px,py);else ctx.lineTo(px,py)});ctx.strokeStyle='#9b7cf4';ctx.lineWidth=2;ctx.stroke();const times=payload.times||[],duration=Number(times[times.length-1]||0),currentRatio=duration>0?Math.max(0,Math.min(1,cursorTime/duration)):0,index=Math.round(currentRatio*(points.length-1)),current=points[index];if(current){ctx.fillStyle='#ffffff';ctx.beginPath();ctx.arc(x(Number(current[0])),y(Number(current[1])),4,0,Math.PI*2);ctx.fill();ctx.strokeStyle='#54a0ff';ctx.lineWidth=2;ctx.stroke()}ctx.fillStyle='#8294aa';ctx.font='10px Segoe UI';ctx.fillText(`X ${minX.toFixed(2)}…${maxX.toFixed(2)} m`,padding,height-4);ctx.fillText('Y ↑',width-34,padding+12);
  }
  async function bindEpisodeSignals(dialog,ep,trajectory){
    const panel=document.createElement('section');panel.id='episodeSignalsPanel';panel.className='episode-signals-panel';panel.innerHTML='<div class="signal-loading">正在读取 Episode 数值轨迹…</div>';const detail=dialog.querySelector('.detail-grid');if(detail?.parentNode)detail.parentNode.insertBefore(panel,detail);else return;
    try{
      const response=await rawFetch(`/api/episodes/${encodeURIComponent(ep.assetId)}/signals?maxPoints=1600`,{cache:'no-store'}),payload=await response.json();if(!response.ok||payload.ok!==true)throw new Error(payload.error||'Episode 数值轨迹读取失败');const channels=new Map(payload.channels.map(channel=>[channel.id,channel])),groups=(payload.groups||[]).filter(group=>(group.channelIds||[]).some(id=>channels.has(id))),segments=extRead('embodiedAnnotations',[]).find(item=>item.assetId===ep.assetId)?.segments||[];
      if(!groups.length)throw new Error('当前 Episode 没有可展示的数值通道');const coordinate=payload.coordinate||{},coordinateClass=coordinate.verified===false?'':' verified';
      const trajectoryMarkup=payload.trajectory?`[div class="signal-trajectory-wrap"][div class="signal-trajectory-head"][b]原始 Tracker XY 轨迹[/b][span]俯视投影；不是已验证的 Tool Frame[/span][/div][canvas class="signal-trajectory" id="episodePoseTrajectory" aria-label="原始 Tracker XY 轨迹投影"][/canvas][/div]`:'';
      panel.innerHTML=m(`[div class="signal-panel-head"][div][div class="signal-panel-title"]State / Action 数值轨迹[/div][div class="signal-panel-sub"]${escapeHtml(payload.frameCount||0)} 帧 · ${escapeHtml((payload.fps??'--'))} FPS · ${escapeHtml(signalMetric(payload.durationSeconds,2))} 秒；曲线游标与视频同步${segments.length?`，叠加 ${segments.length} 个动作分段`:''}[/div][/div][div class="signal-metrics" id="episodeSignalMetrics"] [/div][/div][div class="signal-controls"][label]通道组[/label][select id="episodeSignalGroup"]${groups.map(group=>`<option value="${escapeHtml(group.id)}">${escapeHtml(group.label)}</option>`).join('')}[/select][label]通道[/label][select id="episodeSignalChannel"></select][/div][div class="signal-chart-wrap"][canvas class="signal-chart" id="episodeSignalChart" aria-label="State 和 Action 时序曲线"][/canvas][div class="signal-legend"][span][i class="state"][/i]state[/span][span][i class="action"][/i]action[/span][span][i class="remedy"][/i]修片预览[/span][span]${segments.length?'半透明色块为动作分段；':''}点击曲线可跳转全部视频[/span][/div][/div]${trajectoryMarkup}[div class="signal-coordinate${coordinateClass}"][i data-lucide="${coordinate.verified?'badge-check':'triangle-alert'}"][/i][span]${escapeHtml(coordinate.note||'当前坐标参考系未验证')}[/span][/div]`);lucide.createIcons();
      const groupSelect=panel.querySelector('#episodeSignalGroup'),channelSelect=panel.querySelector('#episodeSignalChannel'),canvas=panel.querySelector('#episodeSignalChart'),metricBox=panel.querySelector('#episodeSignalMetrics'),videos=[...dialog.querySelectorAll('[data-preview-video]')],master=videos[0];
      const updateMetrics=channel=>{const metrics=channel.metrics||{};metricBox.innerHTML=[['MAE',metrics.mae],['P95 误差',metrics.p95AbsError],['最大误差',metrics.maxAbsError],['相关系数',metrics.correlation]].map(([label,value])=>m(`[div class="signal-metric"][span]${label}[/span][b]${signalMetric(value)}[/b][/div]`)).join('')};
      const trajectoryCanvas=panel.querySelector('#episodePoseTrajectory'),draw=()=>{const channel=channels.get(channelSelect.value),currentTime=Number(master?.currentTime||0),activeSegments=Array.isArray(dialog._workbenchSegments)&&dialog._workbenchSegments.length?dialog._workbenchSegments:segments;if(channel){updateMetrics(channel);drawEpisodeSignalChart(canvas,payload,channel,currentTime,activeSegments,dialog._remedyOverlay||[])}if(trajectoryCanvas)drawEpisodePoseTrajectory(trajectoryCanvas,payload,currentTime)};
      dialog._redrawEpisodeSignals=draw;
      const fillChannels=()=>{const group=groups.find(item=>item.id===groupSelect.value)||groups[0],available=(group?.channelIds||[]).map(id=>channels.get(id)).filter(Boolean);channelSelect.innerHTML=available.map(channel=>`<option value="${escapeHtml(channel.id)}">${escapeHtml(channel.label)}${channel.unit?` (${escapeHtml(channel.unit)})`:''}</option>`).join('');draw()};groupSelect.onchange=fillChannels;channelSelect.onchange=draw;canvas.onclick=event=>{const rect=canvas.getBoundingClientRect(),plotLeft=48,plotRight=rect.width-14,ratio=Math.max(0,Math.min(1,(event.clientX-rect.left-plotLeft)/(plotRight-plotLeft))),duration=Number(payload.times?.[payload.times.length-1]||0),time=ratio*duration;videos.forEach(video=>{try{video.currentTime=Math.min(time,Number(video.duration)||time)}catch{}});draw()};if(master)master.addEventListener('timeupdate',draw);fillChannels();setTimeout(draw,0);
    }catch(error){panel.innerHTML=m(`[div class="signal-error"]数值轨迹无法读取：${escapeHtml(error.message)}[/div]`) }
  }
  function bindEpisodePreviewControls(dialog,ep){
    const state=episodePreviewStates.get(ep.assetId),preview=state?.preview;
    const videos=[...dialog.querySelectorAll('[data-preview-video]')],master=videos[0],grid=dialog.querySelector('#episodePreviewGrid'),toggle=dialog.querySelector('#episodePreviewToggle'),seek=dialog.querySelector('#episodePreviewSeek'),clock=dialog.querySelector('#episodePreviewClock');
    if(!master||!grid||!toggle||!seek||!clock)return;
    const shell=dialog.querySelector('.episode-preview-shell');let fullscreenButton=dialog.querySelector('#episodeFullscreen');
    if(!fullscreenButton&&shell){fullscreenButton=document.createElement('button');fullscreenButton.id='episodeFullscreen';fullscreenButton.type='button';fullscreenButton.className='btn';fullscreenButton.title='全屏查看多视角';fullscreenButton.setAttribute('aria-label','全屏查看多视角');fullscreenButton.innerHTML=m('[i data-lucide="maximize"][/i]');toggle.parentElement.appendChild(fullscreenButton);lucide.createIcons()}
    const fullscreenActive=()=>Boolean(shell&&(document.fullscreenElement===shell||document.webkitFullscreenElement===shell||shell.classList.contains('is-fullscreen'))),updateFullscreenButton=()=>{if(!fullscreenButton)return;const active=fullscreenActive();fullscreenButton.title=active?'退出全屏':'全屏查看多视角';fullscreenButton.setAttribute('aria-label',fullscreenButton.title);fullscreenButton.innerHTML=m(`[i data-lucide="${active?'minimize':'maximize'}"][/i]`);lucide.createIcons()},onFullscreenChange=()=>updateFullscreenButton();
    document.addEventListener('fullscreenchange',onFullscreenChange);document.addEventListener('webkitfullscreenchange',onFullscreenChange);
    const cleanupFullscreen=()=>{document.removeEventListener('fullscreenchange',onFullscreenChange);document.removeEventListener('webkitfullscreenchange',onFullscreenChange);shell?.classList.remove('is-fullscreen');if(shell&&(document.fullscreenElement===shell||document.webkitFullscreenElement===shell)){try{const result=(document.exitFullscreen||document.webkitExitFullscreen)?.call(document);result?.catch?.(()=>{})}catch{}}};dialog.querySelector('[data-close-dialog]')?.addEventListener('click',cleanupFullscreen);
    if(fullscreenButton&&shell)fullscreenButton.onclick=async()=>{try{if(fullscreenActive()){if(document.exitFullscreen)await document.exitFullscreen();else if(document.webkitExitFullscreen)document.webkitExitFullscreen();else shell.classList.remove('is-fullscreen')}else if(shell.requestFullscreen)await shell.requestFullscreen();else if(shell.webkitRequestFullscreen)shell.webkitRequestFullscreen();else shell.classList.add('is-fullscreen')}catch{shell.classList.toggle('is-fullscreen')}updateFullscreenButton()};
    let duration=Number(preview?.durationSeconds||0),timeText=value=>`${formatDurationSeconds(value)} / ${formatDurationSeconds(duration)}`;
    const syncDuration=()=>{const values=videos.map(video=>Number(video.duration)).filter(value=>Number.isFinite(value)&&value>0);if(values.length){duration=Math.max(duration,...values);seek.max=String(duration);clock.textContent=timeText(Number(master.currentTime||0))}};
    const playAll=async()=>{const results=await Promise.allSettled(videos.map(video=>video.play())),failed=results.filter(result=>result.status==='rejected');if(failed.length)showToast(`${failed.length} 路视频未能播放，请使用“重新连接视频”后重试`);toggle.innerHTML=m(failed.length||master.paused?'[i data-lucide="play"][/i]':'[i data-lucide="pause"][/i]');lucide.createIcons()};
    const pauseAll=()=>videos.forEach(video=>video.pause());
    toggle.onclick=()=>{if(master.paused)playAll();else pauseAll()};
    videos.forEach((video,index)=>{video.onloadedmetadata=()=>{syncDuration();if(index>0&&Number.isFinite(master.currentTime))video.currentTime=master.currentTime};video.onplay=()=>{videos.filter(item=>item!==video).forEach(item=>{if(item.paused)item.play().catch(()=>{})});toggle.innerHTML=m('[i data-lucide="pause"][/i]');lucide.createIcons()};video.onpause=()=>{if(videos.every(item=>item.paused)){toggle.innerHTML=m('[i data-lucide="play"][/i]');lucide.createIcons()}};video.onclick=()=>{const key=video.dataset.previewVideo,cameraButton=dialog.querySelector(`[data-preview-camera="${key}"]`);if(cameraButton)cameraButton.click();else if(master.paused)playAll();else pauseAll()}});
    master.ontimeupdate=()=>{const time=Number(master.currentTime||0);seek.value=String(Math.min(time,duration));clock.textContent=timeText(time);videos.filter(video=>video!==master&&video.readyState>=1&&Math.abs(Number(video.currentTime||0)-time)>.18).forEach(video=>{try{video.currentTime=time}catch{}})};
    seek.oninput=()=>{const time=Number(seek.value||0);videos.forEach(video=>{try{video.currentTime=time}catch{}});clock.textContent=timeText(time)};
    dialog.querySelectorAll('[data-preview-camera]').forEach(button=>button.onclick=()=>{const key=button.dataset.previewCamera;dialog.querySelectorAll('[data-preview-camera]').forEach(item=>item.classList.toggle('active',item===button));grid.classList.toggle('single-camera',key!=='all');videos.forEach(video=>{const active=key==='all'||video.dataset.previewVideo===key;video.classList.toggle('active',active);if(active)video.play().catch(()=>{});else video.pause()})});
    dialog.querySelectorAll('[data-preview-thumb]').forEach(button=>button.onclick=()=>{const ratio=[0,.5,1][Number(button.dataset.previewThumb)]||0;videos.forEach(video=>{video.currentTime=duration*ratio});seek.value=String(duration*ratio);clock.textContent=timeText(duration*ratio)});
    const externalVideos=[...dialog.querySelectorAll('[data-external-video]')],externalStatus=dialog.querySelector('#externalVideoStatus'),retry=dialog.querySelector('#externalVideoRetry');
    if(externalVideos.length&&externalStatus){
      const statusText=externalStatus.querySelector('span'),refreshStatus=()=>{const failed=externalVideos.filter(video=>video.error),ready=externalVideos.filter(video=>video.readyState>=1);if(failed.length){statusText.textContent=`${failed.length}/${externalVideos.length} 路视频连接失败；可重新连接，若仍失败请检查原始文件`;statusText.classList.add('failed')}else if(ready.length===externalVideos.length){statusText.textContent=`${externalVideos.length} 路机位已连接，统一播放和拖动进度`;statusText.classList.remove('failed')}else{statusText.textContent=`正在连接 ${ready.length}/${externalVideos.length} 路机位`;statusText.classList.remove('failed')}};
      externalVideos.forEach(video=>{video.addEventListener('loadedmetadata',refreshStatus);video.addEventListener('loadeddata',refreshStatus);video.addEventListener('error',refreshStatus)});
      if(retry)retry.onclick=()=>{retry.disabled=true;statusText.textContent='正在重新连接全部机位';statusText.classList.remove('failed');externalVideos.forEach(video=>{const source=video.dataset.source||video.currentSrc,separator=source.includes('?')?'&':'?';video.src=`${source}${separator}retry=${Date.now()}`;video.load()});setTimeout(()=>{retry.disabled=false;refreshStatus()},1200)};
      refreshStatus();
    }
    if(window.matchMedia?.('(max-width: 760px)').matches)dialog.querySelector('[data-preview-camera="camera_0"]')?.click();
  }
  function bindEpisodePhysicsAndRefinery(dialog,ep,trajectory){
    if(!trajectory||!trajectory.serverFile)return;
    const prod=trajectory.inspection?.production||{},phys=prod.schema?.physics||prod.hdf5?.physics||prod.umi?.physics||null,vis=prod.media?.visual||prod.hdf5?.visual||prod.umi?.visual||null,pm=phys?.metrics||{};
    const isRefinable=isSequenceAsset(trajectory)||isUmiSessionAsset(trajectory)||/\.parquet$/i.test(trajectory.relativePath||trajectory.name||'');
    if(!phys&&!vis&&!isRefinable)return;
    const panel=document.createElement('section');panel.id='episodePhysicsRefineryPanel';panel.className='refinery-panel';
    const lagLabel=pm.lagFrames?`${pm.lagFrames} 帧${pm.lagIsHardwareCharacteristic?'（硬件固有）':''}`:'0 帧';
    const trimHint=pm.suggestedTrimIn!=null&&pm.suggestedTrimOut!=null?`${pm.suggestedTrimIn} ~ ${pm.suggestedTrimOut}`:'--';
    const canSave=can('问题处置','资产管理','数据集发布');
    panel.innerHTML=m(`[div class="refinery-head"][div][b]具身物理/视觉遥测与可逆修片（Refinery）[/b][small]所有修片仅以 JSON 配方保存，原盘文件零修改，导出 LeRobot / MCAP / Zarr 时实时生效[/small][/div][span class="physics-badge ${phys?.status==='invalid'?'bad':phys?.status==='warning'?'warn':'good'}"]${phys?`物理状态：${phys.status}`:'待执行物理质检'}[/span][/div]
      [div class="refinery-telemetry"]
        [div class="refinery-stat"][span]SPARC 平滑度[/span][b]${signalMetric(pm.sparcScore,3)}[/b][/div]
        [div class="refinery-stat"][span]LDJ 加加速度[/span][b]${signalMetric(pm.ldjScore,2)}[/b][/div]
        [div class="refinery-stat"][span]控制滞后[/span][b]${escapeHtml(lagLabel)}[/b][/div]
        [div class="refinery-stat"][span]单帧毛刺[/span][b]${Number(pm.spikeCount||0)} 处[/b][/div]
        [div class="refinery-stat"][span]首尾静止占比[/span][b]${pm.idleRatio!=null?`${(Number(pm.idleRatio)*100).toFixed(1)}%`:'--'}[/b][/div]
        [div class="refinery-stat"][span]建议裁剪窗[/span][b]${escapeHtml(trimHint)}[/b][/div]
        [div class="refinery-stat"][span]视觉中位锐度[/span][b]${signalMetric(vis?.sharpnessMedian,1)}[/b][/div]
      [/div]
      ${isRefinable?`[div class="refinery-controls"]
        [label class="refinery-check"][input type="checkbox" id="refineryAutoSpike"${pm.spikeCount?' checked':''} /]自动修单帧毛刺[/label]
        [div class="field"][label]滞后对齐（帧）[/label][input id="refineryLagShift" type="number" min="-8" max="8" value="${Number(pm.suggestedLagShift||0)}" /][/div]
        [div class="field"][label]几何保真平滑[/label][select id="refinerySmoothWindow"][option value="0"]关闭[/option][option value="5"]Savitzky-Golay 5[/option][option value="7"]Savitzky-Golay 7[/option][option value="9"]Savitzky-Golay 9[/option][/select][/div]
        [div class="field"][label]平滑目标[/label][select id="refinerySmoothCols"][option value="action"]仅 action[/option][option value="both"]state + action[/option][/select][/div]
        [div class="field"][label]裁剪起点帧[/label][input id="refineryTrimIn" type="number" min="0" placeholder="${pm.suggestedTrimIn??''}" value="${pm.suggestedTrimIn??''}" /][/div]
        [div class="field"][label]裁剪终点帧[/label][input id="refineryTrimOut" type="number" min="0" placeholder="${pm.suggestedTrimOut??''}" value="${pm.suggestedTrimOut??''}" /][/div]
        [button class="btn" id="refineryPreviewBtn" type="button"][i data-lucide="sparkles"][/i]预览修片效果[/button]
        ${canSave?'[button class="btn primary" id="refinerySaveBtn" type="button"][i data-lucide="save"][/i]保存到批次配方[/button][button class="btn" id="refineryClearBtn" type="button"]清除本条配方[/button]':''}
      [/div][div class="refinery-preview-box" id="remedyPreviewResult" hidden][/div]`:''}`);
    const detail=dialog.querySelector('.detail-grid');if(detail?.parentNode)detail.parentNode.insertBefore(panel,detail);else return;
    lucide.createIcons();
    if(!isRefinable)return;
    const buildEntry=()=>{
      const entry={};
      if(panel.querySelector('#refineryAutoSpike')?.checked)entry.autoRepairSpikes=true;
      const lag=Number(panel.querySelector('#refineryLagShift')?.value||0);if(Number.isFinite(lag)&&lag!==0)entry.lagShift=Math.max(-8,Math.min(8,Math.round(lag)));
      const win=Number(panel.querySelector('#refinerySmoothWindow')?.value||0);
      if(win>=5){const colMode=panel.querySelector('#refinerySmoothCols')?.value||'action';entry.smooth={window:win,polyorder:2,columns:colMode==='both'?['action','observation.state']:['action']}}
      const tInRaw=panel.querySelector('#refineryTrimIn')?.value.trim(),tOutRaw=panel.querySelector('#refineryTrimOut')?.value.trim();
      if(tInRaw!==''&&tOutRaw!==''){const t0=Number(tInRaw),t1=Number(tOutRaw);if(Number.isFinite(t0)&&Number.isFinite(t1)&&t1>t0)entry.trim=[Math.max(0,Math.floor(t0)),Math.floor(t1)]}
      return entry;
    };
    const previewBox=panel.querySelector('#remedyPreviewResult');
    if(trajectory.bundleId){
      rawFetch(`/api/bundles/${encodeURIComponent(trajectory.bundleId)}/recipe`,{cache:'no-store'}).then(r=>r.json()).then(d=>{
        const saved=d?.recipe?.episodes?.[ep.assetId];if(!saved)return;
        if(saved.autoRepairSpikes)panel.querySelector('#refineryAutoSpike').checked=true;
        if(saved.lagShift!=null)panel.querySelector('#refineryLagShift').value=String(saved.lagShift);
        if(saved.smooth?.window)panel.querySelector('#refinerySmoothWindow').value=String(saved.smooth.window);
        if(saved.smooth?.columns?.includes('observation.state'))panel.querySelector('#refinerySmoothCols').value='both';
        if(Array.isArray(saved.trim)&&saved.trim.length===2){panel.querySelector('#refineryTrimIn').value=String(saved.trim[0]);panel.querySelector('#refineryTrimOut').value=String(saved.trim[1])}
      }).catch(()=>{});
    }
    panel.querySelector('#refineryPreviewBtn')?.addEventListener('click',async event=>{
      const btn=event.currentTarget;btn.disabled=true;btn.textContent='计算中…';
      try{
        const resp=await rawFetch(`/api/episodes/${encodeURIComponent(ep.assetId)}/remedy-preview`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({recipe:buildEntry()})}),data=await resp.json();
        if(!resp.ok||data.ok!==true)throw new Error(data.error||'修片预览失败');
        dialog._remedyOverlay=data.overlay||[];dialog._redrawEpisodeSignals?.();
        previewBox.hidden=false;
        previewBox.innerHTML=`<b>修片前后对比（纯只读预览 · 已在曲线图叠加 ${(data.overlay||[]).length} 个绿点差值）</b><div class="refinery-diff-grid"><div><span>单帧毛刺</span><b>${data.before.spikeCount} → ${data.after.spikeCount}</b></div><div><span>控制滞后</span><b>${data.before.lagFrames} → ${data.after.lagFrames} 帧</b></div><div><span>SPARC 平滑度</span><b>${signalMetric(data.before.sparcScore,3)} → ${signalMetric(data.after.sparcScore,3)}${data.sparcGain!=null?` (${data.sparcGain>=0?'+':''}${data.sparcGain})`:''}</b></div><div><span>帧数变化</span><b>${data.summary.framesBefore} → ${data.summary.framesAfter}（裁 ${data.summary.trimmedFrames}）</b></div></div>`;
      }catch(error){previewBox.hidden=false;previewBox.innerHTML=`<span style="color:var(--red)">预览失败：${escapeHtml(error.message)}</span>`}finally{btn.disabled=false;btn.innerHTML=m('[i data-lucide="sparkles"][/i]预览修片效果');lucide.createIcons()}
    });
    const saveRecipe=async(clear=false)=>{
      if(!trajectory.bundleId){showToast('当前资产未归属批次，无法保存批次配方');return}
      const btn=panel.querySelector(clear?'#refineryClearBtn':'#refinerySaveBtn');if(btn)btn.disabled=true;
      try{
        const curResp=await rawFetch(`/api/bundles/${encodeURIComponent(trajectory.bundleId)}/recipe`,{cache:'no-store'}),curData=await curResp.json();
        const nextRecipe={version:'refinery-recipe-v1',episodes:{...(curData?.recipe?.episodes||{})}};
        if(clear)delete nextRecipe.episodes[ep.assetId];
        else{const entry=buildEntry();if(!Object.keys(entry).length){showToast('请至少勾选或填写一项修片参数');return}nextRecipe.episodes[ep.assetId]=entry}
        const saveResp=await rawFetch(`/api/bundles/${encodeURIComponent(trajectory.bundleId)}/recipe`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({recipe:nextRecipe})}),saveData=await saveResp.json();
        if(!saveResp.ok||saveData.ok!==true)throw new Error(saveData.error||'保存配方失败');
        bundleDiagnosticsUiCache.delete(trajectory.bundleId);
        showToast(clear?'已清除该 Episode 修片配方':'可逆修片配方已保存，将在交付转换时生效');
      }catch(error){showToast(error.message)}finally{if(btn)btn.disabled=false}
    };
    panel.querySelector('#refinerySaveBtn')?.addEventListener('click',()=>saveRecipe(false));
    panel.querySelector('#refineryClearBtn')?.addEventListener('click',()=>saveRecipe(true));
  }
  let activeEpisodeKeydownHandler=null;
  function cleanupEpisodeKeydown(){
    if(activeEpisodeKeydownHandler){window.removeEventListener('keydown',activeEpisodeKeydownHandler);activeEpisodeKeydownHandler=null}
  }
  function bindEpisodeWorkbench(dialog,ep,trajectory){
    cleanupEpisodeKeydown();
    if(!trajectory)return;
    const fps=Math.max(1,Number(ep.fps||20));
    const totalFrames=Math.max(1,Number(ep.frameCount||Math.round((ep.durationSeconds||1)*fps)||1));
    const videos=[...dialog.querySelectorAll('[data-preview-video]')],master=videos[0];
    const controlsBar=dialog.querySelector('.episode-preview-controls');
    let frameReadout=null;
    const getCurrentFrame=()=>{if(!master)return 0;const t=Number(master.currentTime||0);return Math.max(0,Math.min(totalFrames-1,Math.round(t*fps)))};
    const seekToFrame=frame=>{
      const target=Math.max(0,Math.min(totalFrames-1,Math.round(frame)));
      const time=target/fps;
      videos.forEach(video=>{try{video.currentTime=Number.isFinite(video.duration)?Math.min(time,video.duration):time}catch{}});
      const seek=dialog.querySelector('#episodePreviewSeek');if(seek)seek.value=String(time);
      updatePlayhead();
      dialog._redrawEpisodeSignals?.();
    };
    const stepFrames=delta=>seekToFrame(getCurrentFrame()+delta);
    if(controlsBar&&master){
      const stepWrap=document.createElement('div');stepWrap.className='wb-step-group';
      stepWrap.innerHTML='<button type="button" class="wb-step-btn" data-step="-5" title="后退 5 帧 (Shift+A)">-5</button><button type="button" class="wb-step-btn" data-step="-1" title="上一帧 (A)">-1</button><button type="button" class="wb-step-btn" data-step="1" title="下一帧 (D)">+1</button><button type="button" class="wb-step-btn" data-step="5" title="前进 5 帧 (Shift+D)">+5</button><select class="wb-speed-select" id="wbPlaybackSpeed" title="播放倍速"><option value="0.25">0.25x</option><option value="0.5">0.5x</option><option value="1" selected>1x</option><option value="1.5">1.5x</option><option value="2">2x</option><option value="3">3x</option></select><span class="wb-frame-readout" id="wbFrameReadout">帧 0 / '+totalFrames+'</span>';
      controlsBar.appendChild(stepWrap);
      frameReadout=stepWrap.querySelector('#wbFrameReadout');
      stepWrap.querySelectorAll('[data-step]').forEach(btn=>btn.onclick=()=>stepFrames(Number(btn.dataset.step)));
      const speedSel=stepWrap.querySelector('#wbPlaybackSpeed');
      if(speedSel)speedSel.onchange=()=>{const rate=Number(speedSel.value)||1;videos.forEach(video=>{try{video.playbackRate=rate}catch{}})};
    }

    const labelMeta={success:{text:'成功',key:'S'},fail:{text:'失败',key:'F'},intermediate:{text:'中间态',key:'N'},tail:{text:'尾部',key:'T'},discard:{text:'丢弃',key:'X'}};
    let segments=(Array.isArray(trajectory.temporalSegments)?trajectory.temporalSegments:[]).map(seg=>({...seg}));
    let selectedSegIdx=segments.length?0:-1;
    let draftIn=null,draftOut=null,dirty=false;
    let currentTier=trajectory.qualityTier||null;
    dialog._workbenchSegments=segments;

    const orderedList=(document.getElementById('episodeRows')?getFilteredEpisodes():getEpisodes());
    const currentIdx=orderedList.findIndex(item=>item.id===ep.id);
    const prevEp=currentIdx>0?orderedList[currentIdx-1]:null;
    const nextEp=currentIdx>=0&&currentIdx<orderedList.length-1?orderedList[currentIdx+1]:null;

    const panel=document.createElement('section');panel.id='episodeWorkbenchPanel';panel.className='wb-panel';
    panel.innerHTML=`
      <div class="wb-head">
        <div class="wb-head-title">
          <span>键盘优先质检与多轨切分工作台</span>
          <span id="wbCurrentTierBadge"></span>
          <span id="wbDirtyFlag" style="font-size:11px;color:#fbbf24" hidden>● 未保存</span>
        </div>
        <div class="wb-tier-actions">
          <button type="button" class="wb-btn" id="wbTierS" title="标为精选通过 S (Shift+P)">通过 S（精选） <kbd>Shift+P</kbd></button>
          <button type="button" class="wb-btn" id="wbTierA" title="标为普通通过 A (P)">通过 A <kbd>P</kbd></button>
          <button type="button" class="wb-btn" id="wbTierFail" title="标为不通过 (Shift+X)">不通过 <kbd>Shift+X</kbd></button>
          <button type="button" class="wb-btn" id="wbTierClear" title="清除人工评级">清除</button>
          <button type="button" class="wb-btn" id="wbPrevEp"${prevEp?'':' disabled'}>上一条</button>
          <button type="button" class="wb-btn primary" id="wbNextEp"${nextEp?'':' disabled'} title="保存并进入下一条 Episode (Enter)">保存并下一条 <kbd>Enter</kbd></button>
        </div>
      </div>
      <div class="wb-timeline-wrap">
        <div class="wb-timeline-bar" id="wbTimelineBar" title="点击跳转帧；使用 I / O 设起止点并分段">
          <div class="wb-draft-range" id="wbDraftRange" hidden></div>
          <div class="wb-playhead" id="wbPlayhead" style="left:0%"></div>
        </div>
        <div class="wb-seg-actions">
          <button type="button" class="wb-btn" id="wbMarkIn">设起点 <kbd>I</kbd></button>
          <button type="button" class="wb-btn" id="wbMarkOut">设终点 <kbd>O</kbd></button>
          <button type="button" class="wb-btn" id="wbAddSeg">新建分段</button>
          <button type="button" class="wb-btn" data-seg-label="success">成功 <kbd>S</kbd></button>
          <button type="button" class="wb-btn" data-seg-label="fail">失败 <kbd>F</kbd></button>
          <button type="button" class="wb-btn" data-seg-label="intermediate">中间态 <kbd>N</kbd></button>
          <button type="button" class="wb-btn" data-seg-label="tail">尾部 <kbd>T</kbd></button>
          <button type="button" class="wb-btn" data-seg-label="discard">丢弃 <kbd>X</kbd></button>
          <button type="button" class="wb-btn" id="wbDelSeg">删选中</button>
          <button type="button" class="wb-btn" id="wbAutoSegDry" title="CPU 运动学自动预标试跑（不落盘，仅在时间轴预览）">CPU 预标试跑</button>
          <button type="button" class="wb-btn primary" id="wbSaveSegs">保存分段 <kbd>Ctrl+S</kbd></button>
        </div>
        <div class="wb-seg-list" id="wbSegList"></div>
      </div>
      <div class="wb-shortcuts" id="wbShortcutBar">
        <span><kbd>Space</kbd> 播放/暂停</span>
        <span><kbd>A</kbd>/<kbd>D</kbd> ±1帧</span>
        <span><kbd>Shift+A/D</kbd> ±5帧</span>
        <span><kbd>I</kbd>/<kbd>O</kbd> 设起止</span>
        <span><kbd>Q</kbd>/<kbd>E</kbd> 切段</span>
        <span><kbd>S</kbd>/<kbd>F</kbd>/<kbd>N</kbd>/<kbd>T</kbd>/<kbd>X</kbd> 标类型</span>
        <span><kbd>P</kbd>/<kbd>Shift+P</kbd> 定级 A/S</span>
        <span><kbd>Ctrl+S</kbd> 保存</span>
        <span><kbd>Enter</kbd> 下一条</span>
      </div>`;
    const detail=dialog.querySelector('.detail-grid');
    if(detail?.parentNode)detail.parentNode.insertBefore(panel,detail);else return;

    const timelineBar=panel.querySelector('#wbTimelineBar'),draftEl=panel.querySelector('#wbDraftRange'),playheadEl=panel.querySelector('#wbPlayhead'),segListEl=panel.querySelector('#wbSegList'),tierBadgeEl=panel.querySelector('#wbCurrentTierBadge'),dirtyEl=panel.querySelector('#wbDirtyFlag');

    const updateTierUi=()=>{
      tierBadgeEl.innerHTML=m(qualityTierBadge(currentTier));
      panel.querySelector('#wbTierS').classList.toggle('active-s',currentTier==='S');
      panel.querySelector('#wbTierA').classList.toggle('active-a',currentTier==='A');
      panel.querySelector('#wbTierFail').classList.toggle('active-fail',currentTier==='fail');
    };
    const updatePlayhead=()=>{
      const f=getCurrentFrame();
      const pct=Math.max(0,Math.min(100,(f/Math.max(1,totalFrames-1))*100));
      if(playheadEl)playheadEl.style.left=`${pct}%`;
      if(frameReadout)frameReadout.textContent=`帧 ${f} / ${totalFrames}`;
    };
    const renderTimeline=()=>{
      timelineBar.querySelectorAll('.wb-seg-block').forEach(node=>node.remove());
      segments.forEach((seg,idx)=>{
        const left=(Math.max(0,seg.startFrame)/Math.max(1,totalFrames))*100;
        const width=Math.max(1.5,((Math.max(seg.startFrame,seg.endFrame)-seg.startFrame+1)/Math.max(1,totalFrames))*100);
        const block=document.createElement('div');
        block.className=`wb-seg-block label-${seg.label}${idx===selectedSegIdx?' selected':''}`;
        block.style.left=`${Math.min(98.5,left)}%`;
        block.style.width=`${Math.min(100-left,width)}%`;
        block.textContent=`${labelMeta[seg.label]?.text||seg.label} ${seg.startFrame}-${seg.endFrame}`;
        block.onclick=event=>{event.stopPropagation();selectedSegIdx=idx;renderTimeline();seekToFrame(seg.startFrame)};
        timelineBar.insertBefore(block,draftEl);
      });
      if(draftIn!=null||draftOut!=null){
        const lo=draftIn!=null&&draftOut!=null?Math.min(draftIn,draftOut):(draftIn??draftOut);
        const hi=draftIn!=null&&draftOut!=null?Math.max(draftIn,draftOut):lo;
        const left=(lo/Math.max(1,totalFrames))*100;
        const width=Math.max(1.5,((hi-lo+1)/Math.max(1,totalFrames))*100);
        draftEl.hidden=false;draftEl.style.left=`${left}%`;draftEl.style.width=`${Math.min(100-left,width)}%`;
      }else draftEl.hidden=true;
      segListEl.innerHTML=segments.length?segments.map((seg,idx)=>`<button type="button" class="wb-seg-chip${idx===selectedSegIdx?' selected':''}" data-seg-idx="${idx}"><i class="wb-seg-dot label-${seg.label}"></i>#${idx+1} ${labelMeta[seg.label]?.text||seg.label} (${seg.startFrame}–${seg.endFrame})</button>`).join(''):'<span style="font-size:11px;color:#94a3b8">尚未划分片段：播放到目标帧按 I 设起点、O 设终点即可自动创建片段</span>';
      segListEl.querySelectorAll('[data-seg-idx]').forEach(btn=>btn.onclick=()=>{selectedSegIdx=Number(btn.dataset.segIdx);renderTimeline();seekToFrame(segments[selectedSegIdx]?.startFrame||0)});
      if(dirtyEl)dirtyEl.hidden=!dirty;
      dialog._workbenchSegments=segments.map(seg=>({...seg,skill:labelMeta[seg.label]?.text||seg.label}));
      dialog._redrawEpisodeSignals?.();
    };
    const commitDraftIfComplete=()=>{
      if(draftIn!=null&&draftOut!=null){
        const lo=Math.min(draftIn,draftOut),hi=Math.max(draftIn,draftOut);
        segments.push({id:`SEG-${Date.now().toString(36)}`,startFrame:lo,endFrame:hi,label:'success',note:''});
        segments.sort((a,b)=>a.startFrame-b.startFrame||a.endFrame-b.endFrame);
        selectedSegIdx=segments.findIndex(s=>s.startFrame===lo&&s.endFrame===hi);
        draftIn=null;draftOut=null;dirty=true;
        renderTimeline();
      }
    };
    const setTier=async tier=>{
      try{
        const resp=await rawFetch(`/api/episodes/${encodeURIComponent(ep.assetId)}/qc-tier`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({tier})}),data=await resp.json();
        if(!resp.ok||data.ok!==true)throw new Error(data.error||'设置评级失败');
        currentTier=data.qualityTier||null;
        saveAssets(getAssets().map(asset=>asset.id===ep.assetId?{...asset,qualityTier:currentTier,qualityTierAt:data.qualityTierAt,qualityTierBy:data.qualityTierBy}:asset));
        updateTierUi();
        if(document.getElementById('episodeRows'))renderEpisodeRows();
        showToast(currentTier?`已将 ${ep.id} 定级为 ${currentTier==='fail'?'不通过':`通过 ${currentTier}`}`:'已清除人工评级');
      }catch(error){showToast(error.message)}
    };
    const saveSegments=async(silent=false)=>{
      try{
        const resp=await rawFetch(`/api/episodes/${encodeURIComponent(ep.assetId)}/segments`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({segments})}),data=await resp.json();
        if(!resp.ok||data.ok!==true)throw new Error(data.error||'保存分段失败');
        segments=data.segments||[];dirty=false;
        saveAssets(getAssets().map(asset=>asset.id===ep.assetId?{...asset,temporalSegments:segments}:asset));
        renderTimeline();
        if(document.getElementById('episodeRows'))renderEpisodeRows();
        if(!silent)showToast(`已保存 ${segments.length} 个时间轴分段`);
        return true;
      }catch(error){showToast(error.message);return false}
    };
    const applyLabel=label=>{
      if(selectedSegIdx<0||!segments[selectedSegIdx]){
        const f=getCurrentFrame();
        segments.push({id:`SEG-${Date.now().toString(36)}`,startFrame:f,endFrame:Math.min(totalFrames-1,f+Math.max(1,Math.round(fps*2))),label,note:''});
        segments.sort((a,b)=>a.startFrame-b.startFrame);
        selectedSegIdx=segments.findIndex(s=>s.startFrame===f&&s.label===label);
      }else{
        segments[selectedSegIdx].label=label;
      }
      dirty=true;renderTimeline();
    };
    const goNextEpisode=async()=>{
      if(dirty){const ok=await saveSegments(true);if(!ok)return}
      if(nextEp)openEpisode(nextEp.id);else showToast('已经是当前列表最后一条 Episode');
    };

    timelineBar.onclick=event=>{const rect=timelineBar.getBoundingClientRect(),ratio=Math.max(0,Math.min(1,(event.clientX-rect.left)/Math.max(1,rect.width)));seekToFrame(Math.round(ratio*(totalFrames-1)))};
    panel.querySelector('#wbTierS').onclick=()=>setTier('S');
    panel.querySelector('#wbTierA').onclick=()=>setTier('A');
    panel.querySelector('#wbTierFail').onclick=()=>setTier('fail');
    panel.querySelector('#wbTierClear').onclick=()=>setTier(null);
    panel.querySelector('#wbPrevEp').onclick=()=>{if(prevEp)openEpisode(prevEp.id)};
    panel.querySelector('#wbNextEp').onclick=goNextEpisode;
    panel.querySelector('#wbMarkIn').onclick=()=>{draftIn=getCurrentFrame();commitDraftIfComplete();renderTimeline()};
    panel.querySelector('#wbMarkOut').onclick=()=>{draftOut=getCurrentFrame();commitDraftIfComplete();renderTimeline()};
    panel.querySelector('#wbAddSeg').onclick=()=>{const f=getCurrentFrame();segments.push({id:`SEG-${Date.now().toString(36)}`,startFrame:f,endFrame:Math.min(totalFrames-1,f+Math.max(1,Math.round(fps*2))),label:'success',note:''});segments.sort((a,b)=>a.startFrame-b.startFrame);selectedSegIdx=segments.findIndex(s=>s.startFrame===f);dirty=true;renderTimeline()};
    panel.querySelectorAll('[data-seg-label]').forEach(btn=>btn.onclick=()=>applyLabel(btn.dataset.segLabel));
    panel.querySelector('#wbDelSeg').onclick=()=>{if(selectedSegIdx>=0&&segments[selectedSegIdx]){segments.splice(selectedSegIdx,1);selectedSegIdx=Math.min(selectedSegIdx,segments.length-1);dirty=true;renderTimeline()}};
    panel.querySelector('#wbAutoSegDry')?.addEventListener('click',async event=>{
      const btn=event.currentTarget;btn.disabled=true;btn.textContent='预标计算中…';
      try{
        const resp=await rawFetch(`/api/episodes/${encodeURIComponent(ep.assetId)}/auto-segment`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({dryRun:true})}),data=await resp.json();
        if(!resp.ok||data.ok!==true)throw new Error(data.error||'CPU 自动预标失败');
        segments=(data.segments||[]).map(s=>({...s}));selectedSegIdx=segments.length?0:-1;dirty=true;renderTimeline();
        showToast(`CPU 运动学预标试跑完成：建议 ${segments.length} 个分段（尚未落盘，按 Ctrl+S 保存）`);
      }catch(error){showToast(error.message)}finally{btn.disabled=false;btn.textContent='CPU 预标试跑'}
    });
    panel.querySelector('#wbSaveSegs').onclick=()=>saveSegments(false);
    if(master)master.addEventListener('timeupdate',updatePlayhead);

    activeEpisodeKeydownHandler=event=>{
      if(!dialog.classList.contains('show'))return;
      const tag=String(document.activeElement?.tagName||'').toUpperCase();
      if(['INPUT','TEXTAREA','SELECT'].includes(tag)||document.activeElement?.isContentEditable)return;
      const key=event.key;
      if((event.ctrlKey||event.metaKey)&&key.toLowerCase()==='s'){event.preventDefault();saveSegments(false);return}
      if(event.ctrlKey||event.metaKey||event.altKey)return;
      if(key==='Escape'){dialog.classList.remove('show');cleanupEpisodeKeydown();return}
      if(key===' '){event.preventDefault();dialog.querySelector('#episodePreviewToggle')?.click();return}
      if(key==='a'||key==='A'||key==='ArrowLeft'){event.preventDefault();stepFrames(event.shiftKey?-5:-1);return}
      if(key==='d'||key==='D'||key==='ArrowRight'){event.preventDefault();stepFrames(event.shiftKey?5:1);return}
      if(key==='i'||key==='I'){event.preventDefault();draftIn=getCurrentFrame();commitDraftIfComplete();renderTimeline();return}
      if(key==='o'||key==='O'){event.preventDefault();draftOut=getCurrentFrame();commitDraftIfComplete();renderTimeline();return}
      if(key==='q'||key==='Q'){event.preventDefault();if(segments.length){selectedSegIdx=(selectedSegIdx<=0?segments.length-1:selectedSegIdx-1);renderTimeline();seekToFrame(segments[selectedSegIdx].startFrame)}return}
      if(key==='e'||key==='E'){event.preventDefault();if(segments.length){selectedSegIdx=(selectedSegIdx+1)%segments.length;renderTimeline();seekToFrame(segments[selectedSegIdx].startFrame)}return}
      if(key==='s'){event.preventDefault();applyLabel('success');return}
      if(key==='f'||key==='F'){event.preventDefault();applyLabel('fail');return}
      if(key==='n'||key==='N'){event.preventDefault();applyLabel('intermediate');return}
      if(key==='t'||key==='T'){event.preventDefault();applyLabel('tail');return}
      if(key==='x'){event.preventDefault();applyLabel('discard');return}
      if(key==='X'&&event.shiftKey){event.preventDefault();setTier('fail');return}
      if(key==='p'&&!event.shiftKey){event.preventDefault();setTier('A');return}
      if(key==='P'&&event.shiftKey){event.preventDefault();setTier('S');return}
      if(key==='Enter'){event.preventDefault();goNextEpisode();return}
    };
    window.addEventListener('keydown',activeEpisodeKeydownHandler);
    updateTierUi();renderTimeline();updatePlayhead();
  }
  function openEpisode(id){
    const ep=getEpisodes().find(item=>item.id===id);if(!ep)return;
    const assets=getAssets(),trajectory=assets.find(item=>item.id===ep.assetId),videos=episodeVideoSources(trajectory,ep.episodeIndex,assets),video=videos[0],previewState=episodePreviewStates.get(ep.assetId);
    if((isSequenceAsset(trajectory)||isUmiSessionAsset(trajectory))&&!previewState){refreshEpisodePreviewStates(false).then(()=>{if(episodePreviewStates.has(ep.assetId))openEpisode(id)});return}
    const annotations=extRead('embodiedAnnotations',[]),annotation=annotations.find(item=>item.assetId===ep.assetId),issues=extRead('embodiedIssues',[]).filter(item=>item.assetId===ep.assetId&&item.status!=='已关闭'),media=episodePreviewMarkup(ep,trajectory,videos);
    const dialog=document.getElementById('episodeDialog');dialog.innerHTML=m(`[div class="search-box" style="width:min(1120px,calc(100vw - 30px))"][div class="popover-head"][span]${escapeHtml(ep.id)} · ${escapeHtml(ep.duration)}${videos.length?` · ${videos.length} 路视角`:''}[/span][button class="close" data-close-dialog][i data-lucide="x"][/i][/button][/div][div style="padding:17px;max-height:82vh;overflow:auto"]${media}[div class="detail-grid" style="margin-top:16px"][div class="detail-card"][span]轨迹 / 源目录[/span][b]${escapeHtml(trajectory?.relativePath||trajectory?.sourceDirectory||'--')}[/b][/div][div class="detail-card"][span]预览来源[/span][b]${trajectory?.serverFile?.mode==='external-hdf5-sequence'?'HDF5 四路 RGB':trajectory?.serverFile?.mode==='external-umi-session'?'UMI RGB 原始视频':videos.length?`${videos.length} 路原始视频 · 多视角同步`:'原始视频文件'}[/b][/div][div class="detail-card"][span]帧数 / 时长[/span][b]${escapeHtml(ep.frames)} · ${escapeHtml(ep.duration)}[/b][/div][div class="detail-card"][span]质检状态[/span][b]${escapeHtml(ep.status)}[/b][/div][div class="detail-card"][span]标注状态[/span][b]${escapeHtml(annotation?.status||'未生成')}[/b][/div][div class="detail-card"][span]未关闭问题[/span][b]${issues.length}[/b][/div][/div][/div][div class="modal-foot"][button class="btn" data-episode-export]导出明细[/button]${isSequenceAsset(trajectory)&&previewState?.status==='ready'?'[button class="btn" id="episodePreviewCleanup"]清理预览缓存[/button]':''}[button class="btn primary" data-episode-annotation]前往标注[/button][/div][/div]`);dialog.classList.add('show');lucide.createIcons();
    const closeEpisodeDialog=()=>{cleanupEpisodeKeydown();dialog.classList.remove('show')};
    dialog.onclick=event=>{if(event.target===dialog)closeEpisodeDialog()};
    dialog.querySelector('[data-close-dialog]').onclick=closeEpisodeDialog;dialog.querySelector('[data-episode-export]').onclick=()=>downloadJson(`${ep.id.replace(/[^a-z0-9_-]/gi,'_')}.json`,{episode:ep,trajectory:trajectory?.relativePath||null,preview:previewState?.preview||null,videos:videos.map(item=>item.relativePath||item.name),annotation:annotation||null,openIssues:issues});dialog.querySelector('[data-episode-annotation]').onclick=()=>{closeEpisodeDialog();activeAnnotationId=annotation?.id||'';navigate('annotation',document.querySelector('.nav button[data-page="annotation"]'))};
    dialog.querySelector('#episodePreviewGenerate')?.addEventListener('click',()=>{const button=dialog.querySelector('#episodePreviewGenerate');button.disabled=true;requestEpisodePreview(ep.assetId,true)});
    dialog.querySelector('#episodePreviewCleanup')?.addEventListener('click',async event=>{event.currentTarget.disabled=true;try{const response=await rawFetch(`/api/episodes/${encodeURIComponent(ep.assetId)}/preview`,{method:'DELETE'}),data=await response.json();if(!response.ok)throw new Error(data.error||'清理预览失败');episodePreviewStates.delete(ep.assetId);closeEpisodeDialog();renderEpisodeRows();showToast('预览缓存已清理')}catch(error){showToast(error.message);event.currentTarget.disabled=false}});
    bindEpisodePreviewControls(dialog,ep);bindEpisodeWorkbench(dialog,ep,trajectory);bindEpisodePhysicsAndRefinery(dialog,ep,trajectory);if(isSequenceAsset(trajectory)||isUmiSessionAsset(trajectory))bindEpisodeSignals(dialog,ep,trajectory);
  }
  function annotationMissingFields(item){
    const missing=[];
    if(!String(item?.instruction||'').trim())missing.push('任务指令');
    if(!['success','failure'].includes(item?.outcome))missing.push('执行结果');
    if(item?.outcome==='failure'&&!String(item?.failureReason||'').trim())missing.push('失败原因');
    if(!Array.isArray(item?.segments)||!item.segments.length)missing.push('动作分段');
    return missing;
  }
  function annotationIsApprovedComplete(item){return item?.status==='已通过'&&annotationMissingFields(item).length===0}
  function annotationGroupKeyOf(item){const asset=getAssets().find(candidate=>candidate.id===item?.assetId);return String(item?.groupKey||(asset?.taskId?`TASK:${asset.taskId}`:item?.bundleId||asset?.bundleId||'')).trim()}
  function annotationGroupsLocal(){
    const remote=extRead('embodiedAnnotationGroups',[]);if(Array.isArray(remote)&&remote.length)return remote;
    const standards=extRead('embodiedAnnotationStandards',{}),annotations=extRead('embodiedAnnotations',[]),map=new Map();
    getAssets().filter(isLogicalEpisodeAsset).forEach(asset=>{const key=annotationGroupKeyOf({assetId:asset.id,bundleId:asset.bundleId,groupKey:asset.taskId?`TASK:${asset.taskId}`:''});if(!key)return;const scopeType=key.startsWith('TASK:')?'task':'bundle';if(!map.has(key))map.set(key,{key,scopeType,scopeId:key.replace(/^TASK:/,''),name:scopeType==='task'?(asset.taskName||key.replace(/^TASK:/,'')):(asset.bundleName||asset.bundleId),episodeCount:0,annotationCount:0});map.get(key).episodeCount++});
    map.forEach((group,key)=>{const standard=standards[key]||{},items=annotations.filter(item=>annotationGroupKeyOf(item)===key);group.annotationCount=items.length;group.stats=annotationGroupStatsLocal(key);group.status=standard.status||(items.some(item=>item.status==='待审核')?'待审核':items.some(item=>item.status==='已驳回')?'已驳回':items.some(item=>item.status==='标注中'||String(item.instruction||'').trim())?'标注中':'待标注');group.instruction=standard.instruction||'';group.note=standard.note||'';group.updatedBy=standard.updatedBy||'';group.reviewer=standard.reviewer||'';group.reviewedAt=standard.reviewedAt||''});
    return [...map.values()];
  }
  function annotationGroupStatsLocal(key){
    const assets=getAssets(),groupAssets=assets.filter(asset=>annotationGroupKeyOf({assetId:asset.id,bundleId:asset.bundleId,groupKey:asset.taskId?`TASK:${asset.taskId}`:''})===key),episodes=groupAssets.filter(isLogicalEpisodeAsset),openIds=new Set(extRead('embodiedIssues',[]).filter(issue=>issue.status!=='已关闭').map(issue=>issue.assetId)),openIssueCount=groupAssets.filter(asset=>openIds.has(asset.id)).length;let videoCovered=0,missingVideoCount=0,qcPendingCount=0;episodes.forEach(asset=>{const episodeIndex=episodeIndexForAsset(asset),embedded=isSequenceAsset(asset)||isUmiSessionAsset(asset),hasVideo=embedded||groupAssets.some(item=>item.bundleId===asset.bundleId&&item.bundleRole==='media'&&item.serverFile&&(new RegExp(`episode_0*${episodeIndex}(?:\\D|$)`,'i').test(item.relativePath||item.name)));if(hasVideo)videoCovered++;else missingVideoCount++;if(!asset.lastQcAt||asset.status!=='已通过')qcPendingCount++});return{episodeCount:episodes.length,videoCovered,missingVideoCount,qcPendingCount,openIssueCount,anomalyCount:missingVideoCount+qcPendingCount+openIssueCount}}
  function annotationGroupFlowLocal(group){
    const assets=getAssets().filter(asset=>annotationGroupKeyOf({assetId:asset.id,bundleId:asset.bundleId,groupKey:asset.taskId?`TASK:${asset.taskId}`:''})===group.key),trajectories=assets.filter(asset=>asset.bundleRole==='trajectory'),sourceAssets=trajectories.length?trajectories:assets.filter(asset=>asset.bundleRole!=='media'),source=[...new Set(sourceAssets.map(asset=>String(asset.format||'').trim().toUpperCase()).filter(Boolean))],bundleIds=new Set(assets.map(asset=>asset.bundleId)),exports=extRead('embodiedExports',[]).filter(job=>bundleIds.has(job.batchId)||(job.batchIds||[]).some(id=>bundleIds.has(id))),delivery=[...new Set(exports.flatMap(job=>{const converted=Object.entries(job.conversions||{}).filter(([,output])=>output?.ok).map(([format])=>format.toUpperCase());return converted.length?converted:[String(job.format||'').toUpperCase()]}).filter(Boolean))];return{source:source.join(' + ')||'原始数据',delivery:delivery.join(' + ')||'未生成',sourceFormats:source,deliveryFormats:delivery}
  }
  function annotationLatestExceptionReview(assetId){return extRead('embodiedExceptionReviews',[]).find(item=>item.assetId===assetId)||null}
  function annotationEpisodeExceptionReasons(episode,group){
    const asset=getAssets().find(item=>item.id===episode.assetId),videos=getAssets().filter(item=>item.bundleId===episode.bundleId&&item.bundleRole==='media'&&item.serverFile&&new RegExp(`episode_0*${episode.episodeIndex}(?:\\D|$)`,'i').test(item.relativePath||item.name)),issues=extRead('embodiedIssues',[]).filter(issue=>issue.assetId===episode.assetId&&issue.status!=='已关闭'),reasons=[];
    if(!hasEpisodeMediaSource(asset,videos))reasons.push('缺视频');
    if(issues.length)reasons.push(`未关闭问题 ${issues.length}`);
    if(!asset?.lastQcAt)reasons.push('待质检');else if(asset.status!=='已通过')reasons.push('质检未通过');
    if(group?.status==='已驳回')reasons.push('标准已驳回');
    return reasons;
  }
  function annotationExceptionEpisodes(group){return getEpisodes().filter(episode=>{const asset=getAssets().find(item=>item.id===episode.assetId);return annotationGroupKeyOf({assetId:episode.assetId,bundleId:episode.bundleId,groupKey:asset?.taskId?`TASK:${asset.taskId}`:''})===group.key}).map(episode=>({episode,reasons:annotationEpisodeExceptionReasons(episode,group),review:annotationLatestExceptionReview(episode.assetId)})).filter(item=>item.reasons.length)}
  function legacyTaskAnnotationTemplate(){
    const allGroups=annotationGroupsLocal(),scopedGroups=annotationScopeFilter==='all'?allGroups:allGroups.filter(item=>item.scopeType===annotationScopeFilter),queue=annotationQueueStatus==='all'?scopedGroups:scopedGroups.filter(item=>item.status===annotationQueueStatus);
    if(!activeAnnotationGroupKey&&activeAnnotationId){const item=extRead('embodiedAnnotations',[]).find(annotation=>annotation.id===activeAnnotationId);activeAnnotationGroupKey=annotationGroupKeyOf(item)}
    const selected=queue.find(item=>item.key===activeAnnotationGroupKey)||queue[0];activeAnnotationGroupKey=selected?.key||'';
    const counts={pending:allGroups.filter(item=>['待标注','标注中'].includes(item.status)).length,review:allGroups.filter(item=>item.status==='待审核').length,approved:allGroups.filter(item=>item.status==='已通过').length,rejected:allGroups.filter(item=>item.status==='已驳回').length},canGenerate=can('标注编辑','资产管理');
    const generate=canGenerate?`<button class="btn" id="generateAnnotations"><i data-lucide="refresh-cw"></i>同步 Episode</button>`:'';
    const kpis=`<div class="ext-kpis"><div class="ext-kpi"><span>待填写指令</span><b>${counts.pending}</b><small>任务或数据集标注</small></div><div class="ext-kpi"><span>待审核</span><b>${counts.review}</b><small>等待标注审核员确认</small></div><div class="ext-kpi"><span>有效通过</span><b>${counts.approved}</b><small>指令已审核并继承到 Episode</small></div><div class="ext-kpi"><span>已驳回</span><b class="${counts.rejected?'danger':''}">${counts.rejected}</b><small>需要修改后重新提交</small></div></div>`;
    if(!selected)return `${kpis}<section class="panel"><div class="panel-head"><div><div class="panel-title">任务指令标注</div><div class="panel-sub">同一采集任务或数据集只需填写并审核一次</div></div>${generate}</div><div class="empty-inline" style="padding:48px">${allGroups.length?'当前筛选条件下没有任务指令。':'暂无可标注任务。完成 Episode 质检后点击“同步 Episode”。'}</div></section>`;
    const editable=['待标注','标注中','已驳回'].includes(selected.status)&&can('标注编辑','资产管理'),reviewable=selected.status==='待审核'&&can('标注审核','资产管理'),reopenable=['已通过','已驳回'].includes(selected.status)&&can('标注编辑','资产管理'),readonly=editable?'':' readonly';
    const episodes=getEpisodes().filter(episode=>{const asset=getAssets().find(item=>item.id===episode.assetId);return annotationGroupKeyOf({assetId:episode.assetId,bundleId:episode.bundleId,groupKey:asset?.taskId?`TASK:${asset.taskId}`:''})===selected.key});
    const localAnnotations=extRead('embodiedAnnotations',[]);
    const episodeRows=episodes.slice(0,12).map(episode=>{const annotation=localAnnotations.find(item=>item.assetId===episode.assetId),instruction=annotation?.instruction||selected.instruction||'';return `<tr><td>${escapeHtml(episode.id)}</td><td>${escapeHtml(instruction||'--')}</td><td>${escapeHtml(episode.task)}</td><td>${typeBadge(episode.type)}</td><td>${statusBadge(episode.status)}</td><td><button class="btn" data-open-annotation-episode="${escapeHtml(episode.id)}">查看</button></td></tr>`}).join('');
    const actionButtons=editable?`<button class="btn" id="saveTaskAnnotation">保存指令</button><button class="btn primary" id="submitTaskAnnotation">提交审核</button>`:reviewable?`<button class="btn danger" id="rejectTaskAnnotation">退回修改</button><button class="btn success" id="approveTaskAnnotation">审核通过</button>`:reopenable?`<button class="btn" id="reopenTaskAnnotation">重新打开</button>`:'';
    const statusHint=selected.autoImported?'系统已解析源 JSONL 并自动匹配全部 Episode，无需人工填写。如需覆盖，请先重新打开。':reviewable?'指令为只读审核视图：确认任务描述后通过或退回。':reopenable?'该任务指令已通过审核。如需修改，请先重新打开。':editable?'该指令会应用到当前范围的全部 Episode，只需提交一次审核。':'当前账号只能查看该任务指令。';
    return `${kpis}<div class="review-layout"><section class="panel"><div class="panel-head"><div><div class="panel-title">${escapeHtml(selected.name)}</div><div class="panel-sub">${selected.scopeType==='task'?'采集任务':'数据集'} · ${selected.episodeCount} 个 Episode · ${selected.autoImported?'源文件自动导入，按 Episode 保留指令':'指令只需标注一次'}</div></div>${statusBadge(selected.status)}</div><div class="annotation-status-strip"><div class="annotation-progress"><div style="width:${selected.status==='已通过'?100:selected.status==='待审核'?90:selected.instruction?40:0}%"></div></div><span>${selected.autoImported?'源文件自动通过':selected.instruction?'指令已填写':'尚未填写指令'}</span><small>${escapeHtml(statusHint)}</small></div><div class="ext-form"><label for="annotationTaskInstruction">${selected.autoImported?'源文件标注指令摘要':'任务指令（当前范围全部 Episode 共用）'}</label><textarea id="annotationTaskInstruction" placeholder="描述该任务的标准操作目标"${readonly}>${escapeHtml(selected.instruction||'')}</textarea><p>${selected.autoImported?`系统已从源 JSONL 自动解析 ${selected.episodeCount} 个 Episode，共 ${selected.instructionCount||1} 条不同指令；交付会按 Episode 使用各自内容。`:`平台内部会将该指令展开到 ${selected.episodeCount} 个 Episode，但不再要求逐 Episode 填写结果或动作分段。`}</p><label for="taskAnnotationNote">审核意见</label><textarea id="taskAnnotationNote" placeholder="退回时必填，通过时可填写复核结论"${reviewable||reopenable?'':' readonly'}>${escapeHtml(selected.note||'')}</textarea><div class="annotation-record-meta"><span>范围编号：${escapeHtml(selected.scopeId)}</span><span>更新人：${escapeHtml(selected.updatedBy||'--')}</span><span>审核人：${escapeHtml(selected.reviewer||'--')}</span><span>审核时间：${escapeHtml(selected.reviewedAt?new Date(selected.reviewedAt).toLocaleString('zh-CN',{hour12:false}):'--')}</span></div><div class="modal-foot" style="padding:13px 0 0">${actionButtons}</div></div></section><section class="panel"><div class="panel-head"><div><div class="panel-title">继承的 Episode</div><div class="panel-sub">显示 ${Math.min(episodes.length,12)} / ${episodes.length} 个 Episode，仅用于查看，不重复标注</div></div>${generate}</div><div class="annotation-toolbar"><select class="filter-select" id="annotationScopeFilter" aria-label="标注范围筛选"><option value="all"${annotationScopeFilter==='all'?' selected':''}>全部范围</option><option value="task"${annotationScopeFilter==='task'?' selected':''}>按采集任务</option><option value="bundle"${annotationScopeFilter==='bundle'?' selected':''}>按数据集</option></select><select class="filter-select" id="annotationQueueStatus" aria-label="指令状态筛选"><option value="all"${annotationQueueStatus==='all'?' selected':''}>全部状态（${scopedGroups.length}）</option>${['待标注','标注中','待审核','已通过','已驳回'].map(status=>`<option value="${status}"${annotationQueueStatus===status?' selected':''}>${status}（${scopedGroups.filter(item=>item.status===status).length}）</option>`).join('')}</select></div><div class="table-scroll"><table class="module-table"><thead><tr><th>Episode</th><th>指令</th><th>来源</th><th>类型</th><th>质检</th><th>操作</th></tr></thead><tbody>${episodeRows||'<tr><td colspan="6"><div class="empty-inline">该范围暂无可查看 Episode</div></td></tr>'}</tbody></table></div><div class="annotation-list">${queue.map(item=>annotationCard(item,selected.key)).join('')}</div></section></div>`;
  }
  function legacyTaskAnnotationCard(item,selectedKey){return `<div class="annotation-card ${item.key===selectedKey?'active':''}" data-annotation-group-key="${escapeHtml(item.key)}"><div><b>${escapeHtml(item.name)}</b><p>${item.scopeType==='task'?'采集任务':'数据集'} · ${item.episodeCount} 个 Episode · ${item.autoImported?'源文件自动解析完成':item.instruction?'指令已填写':'待填写指令'}</p></div>${statusBadge(item.status)}</div>`}
  function annotationIsEditableStatus(item){return ['待标注','标注中','已驳回'].includes(item?.status)}
  function annotationIsAnomaly(item){const stats=item?.stats||{};return item?.status==='已驳回'||Number(stats.missingVideoCount||0)>0||Number(stats.openIssueCount||0)>0||Number(stats.qcPendingCount||0)>0}
  function annotationStepbar(selected){
    const steps=[{label:'选择范围',done:Boolean(selected)},{label:'填写标准',done:Boolean(selected?.instruction)},{label:'提交审核',done:['待审核','已通过'].includes(selected?.status)},{label:'审核通过',done:selected?.status==='已通过'}];
    let current=steps.findIndex(item=>!item.done);if(current<0)current=steps.length-1;
    return `<div class="annotation-stepper" aria-label="标注流程">${steps.map((step,index)=>`<div class="annotation-step ${step.done?'done':''} ${index===current?'current':''}"><span>${step.done?'✓':index+1}</span><div><b>${step.label}</b><small>${index===0?'任务或数据集':index===1?'一次维护，组内继承':index===2?'批量送审':index===3?'进入验收门禁':''}</small></div></div>`).join('')}</div>`;
  }
  function annotationQueueCard(item,selectedKey,canSelect){
    const stats=item.stats||{},anomaly=annotationIsAnomaly(item),checked=annotationBatchSelection.has(item.key),selectable=canSelect&&annotationIsEditableStatus(item)&&Boolean(item.instruction);
    const signal=item.primarySignal||(item.signals||[])[0]||null,signalText=signal?.label||(Number(stats.missingVideoCount||0)?`缺视频 ${stats.missingVideoCount}`:Number(stats.openIssueCount||0)?`问题 ${stats.openIssueCount}`:'');
    return `<article class="annotation-queue-item ${item.key===selectedKey?'active':''}" data-annotation-group-key="${escapeHtml(item.key)}"><div class="annotation-queue-copy"><div><span class="annotation-scope-tag">${item.scopeType==='task'?'任务':'数据集'}</span><b>${escapeHtml(item.name)}</b></div><p>${item.episodeCount} 个 Episode · ${item.instruction?'标准已填写':'待填写标准'}${signalText?` · <em class="${signal?.severity||''}">${escapeHtml(signalText)}</em>`:''}</p></div><div class="annotation-queue-side">${selectable?`<input type="checkbox" data-annotation-select="${escapeHtml(item.key)}" aria-label="选择 ${escapeHtml(item.name)}"${checked?' checked':''}>`:''}${statusBadge(item.status)}</div></article>`;
  }
  function annotationTemplate(){
    const allGroups=annotationGroupsLocal();
    if(!activeAnnotationGroupKey&&activeAnnotationId){const item=extRead('embodiedAnnotations',[]).find(annotation=>annotation.id===activeAnnotationId);activeAnnotationGroupKey=annotationGroupKeyOf(item)}
    const eligibleBatchKeys=new Set(allGroups.filter(item=>annotationIsEditableStatus(item)&&item.instruction).map(item=>item.key));
    annotationBatchSelection=new Set([...annotationBatchSelection].filter(key=>eligibleBatchKeys.has(key)));
    const scopedGroups=annotationScopeFilter==='all'?allGroups:allGroups.filter(item=>item.scopeType===annotationScopeFilter),query=annotationSearch.trim().toLowerCase();
    const queue=scopedGroups.filter(item=>annotationQueueStatus==='all'||(annotationQueueStatus==='anomalies'?annotationIsAnomaly(item):item.status===annotationQueueStatus)).filter(item=>!query||`${item.name} ${item.scopeId}`.toLowerCase().includes(query));
    const selected=queue.find(item=>item.key===activeAnnotationGroupKey)||queue[0]||allGroups.find(item=>item.key===activeAnnotationGroupKey)||allGroups[0]||null;activeAnnotationGroupKey=selected?.key||'';
    const counts={pending:allGroups.filter(item=>['待标注','标注中'].includes(item.status)).length,review:allGroups.filter(item=>item.status==='待审核').length,approved:allGroups.filter(item=>item.status==='已通过').length,anomalies:allGroups.filter(annotationIsAnomaly).length},canEdit=can('标注编辑','资产管理'),canGenerate=canEdit;
    const generate=canGenerate?`<button class="btn" id="generateAnnotations"><i data-lucide="refresh-cw"></i>同步 Episode</button>`:'';
    const kpis=`<div class="ext-kpis annotation-kpis"><div class="ext-kpi"><span>待处理</span><b>${counts.pending}</b><small>填写标准或返修</small></div><div class="ext-kpi"><span>待审核</span><b>${counts.review}</b><small>可批量审核处理</small></div><div class="ext-kpi"><span>已通过</span><b>${counts.approved}</b><small>已进入验收门禁</small></div><div class="ext-kpi"><span>异常</span><b class="${counts.anomalies?'danger':''}">${counts.anomalies}</b><small>缺视频、问题或待质检</small></div></div>`;
    const filters=`<div class="annotation-filterbar simple"><div class="search-box annotation-search"><i data-lucide="search"></i><input id="annotationSearch" value="${escapeHtml(annotationSearch)}" placeholder="搜索任务或数据集" aria-label="搜索任务或数据集"></div><select class="filter-select" id="annotationQueueStatus" aria-label="标准状态筛选"><option value="all"${annotationQueueStatus==='all'?' selected':''}>全部状态（${scopedGroups.length}）</option><option value="anomalies"${annotationQueueStatus==='anomalies'?' selected':''}>仅看异常（${scopedGroups.filter(annotationIsAnomaly).length}）</option>${['待标注','标注中','待审核','已通过','已驳回'].map(status=>`<option value="${status}"${annotationQueueStatus===status?' selected':''}>${status}（${scopedGroups.filter(item=>item.status===status).length}）</option>`).join('')}</select></div>`;
    const side=`<aside class="annotation-sidebar panel"><div class="annotation-sidebar-head"><div><div class="panel-title">处理范围</div><div class="panel-sub">同一范围只维护一条标准</div></div>${statusBadge(selected?.status||'待标注')}</div>${filters}<div class="annotation-batchbar"><span>已选 <b>${annotationBatchSelection.size}</b> 个范围</span><button class="btn primary" id="submitAnnotationBatch"${annotationBatchSelection.size?'':' disabled'}>批量提交</button></div><div class="annotation-queue">${queue.length?queue.map(item=>annotationQueueCard(item,selected?.key,canEdit)).join(''):'<div class="empty-inline">当前筛选条件下没有范围</div>'}</div></aside>`;
    if(!selected)return `${kpis}<section class="panel annotation-empty"><div class="panel-head"><div><div class="panel-title">标注与审核</div><div class="panel-sub">按任务或数据集维护一次标准，组内 Episode 自动继承</div></div>${generate}</div><div class="empty-inline" style="padding:48px">${allGroups.length?'当前筛选条件下没有任务。':'暂无可标注任务。完成 Episode 质检后点击“同步 Episode”。'}</div></section>`;
    const stats=selected.stats||annotationGroupStatsLocal(selected.key),editable=annotationIsEditableStatus(selected)&&canEdit,reviewable=selected.status==='待审核'&&can('标注审核','资产管理'),reopenable=['已通过','已驳回'].includes(selected.status)&&canEdit,readonly=editable?'':' readonly',instruction=String(selected.instruction||''),note=String(selected.note||'');
    const episodes=getEpisodes().filter(episode=>{const asset=getAssets().find(item=>item.id===episode.assetId);return annotationGroupKeyOf({assetId:episode.assetId,bundleId:episode.bundleId,groupKey:asset?.taskId?`TASK:${asset.taskId}`:''})===selected.key});
    const episodeRows=episodes.map(episode=>{const asset=getAssets().find(item=>item.id===episode.assetId),mediaCount=getAssets().filter(item=>item.bundleId===episode.bundleId&&item.bundleRole==='media'&&item.serverFile&&new RegExp(`episode_0*${episode.episodeIndex}(?:\\D|$)`,'i').test(item.relativePath||item.name)).length;return `<tr><td><b>${escapeHtml(episode.id)}</b><br><small>${escapeHtml(asset?.relativePath||'')}</small></td><td>${escapeHtml(episode.task)}</td><td>${typeBadge(episode.type)}</td><td>${mediaCount?`${mediaCount} 个视频`:'<span class="annotation-danger">缺少视频</span>'}</td><td>${statusBadge(episode.status)}</td><td><button class="btn" data-open-annotation-episode="${escapeHtml(episode.id)}">查看</button></td></tr>`}).join('');
    const actionButtons=editable?`<button class="btn primary" id="submitTaskAnnotation">提交审核</button>`:reviewable?`<button class="btn danger" id="rejectTaskAnnotation">退回</button><button class="btn success" id="approveTaskAnnotation">通过</button>`:reopenable?`<button class="btn" id="reopenTaskAnnotation">重新打开</button>`:'';
    const next=allGroups.find(item=>item.key!==selected.key&&annotationIsEditableStatus(item))||allGroups.find(item=>item.key!==selected.key&&item.status==='待审核');
    const statusHint=reviewable?'审核时只读确认标准，不重复填写 Episode。':reopenable?'该标准已进入门禁。需要修改时先重新打开。':editable?'修改后自动保存草稿；提交审核后内容锁定。':'当前账号只能查看。';
    const main=`<section class="annotation-main panel"><div class="annotation-main-head"><div><div class="annotation-eyebrow">${selected.scopeType==='task'?'采集任务':'数据集'} · ${escapeHtml(selected.scopeId)}</div><div class="panel-title">${escapeHtml(selected.name)}</div><div class="panel-sub">${selected.episodeCount} 个 Episode 自动继承这条标准</div></div><div class="row-actions">${statusBadge(selected.status)}${next?`<button class="btn" id="nextAnnotationGroup" data-next-annotation-group="${escapeHtml(next.key)}">下一个待处理</button>`:''}${generate}</div></div>${annotationStepbar(selected)}<div class="annotation-metrics"><div><span>Episode</span><b>${stats.episodeCount}</b><small>逻辑数据条数</small></div><div><span>视频覆盖</span><b>${stats.videoCovered}/${stats.episodeCount}</b><small>${stats.missingVideoCount?`缺少 ${stats.missingVideoCount} 个`:'全部匹配'}</small></div><div><span>质检就绪</span><b>${Math.max(0,stats.episodeCount-stats.qcPendingCount)}/${stats.episodeCount}</b><small>${stats.qcPendingCount?`待完成 ${stats.qcPendingCount} 个`:'全部通过'}</small></div><div><span>未关闭问题</span><b class="${stats.openIssueCount?'danger':''}">${stats.openIssueCount}</b><small>阻断验收的问题</small></div></div><div class="annotation-editor"><div class="ext-form"><label for="annotationTaskInstruction">统一任务指令</label><textarea id="annotationTaskInstruction" placeholder="描述该任务或数据集的标准操作目标"${readonly}>${escapeHtml(instruction)}</textarea><div class="annotation-editor-meta"><span id="annotationAutosaveStatus">${editable?'修改后自动保存':statusHint}</span><span>${editable?'Ctrl/⌘ + Enter 提交 · Alt + ↓ 下一个':statusHint}</span></div>${reviewable?`<label for="taskAnnotationNote">审核意见（退回时必填）</label><textarea id="taskAnnotationNote" placeholder="填写复核结论或退回原因">${escapeHtml(note)}</textarea>`:`<div class="annotation-note">${escapeHtml(note||statusHint)}</div>`}<div class="annotation-actionbar">${actionButtons}<span>${escapeHtml(selected.updatedBy?`最近更新：${selected.updatedBy}`:'')} ${escapeHtml(selected.reviewedAt?`· 审核：${new Date(selected.reviewedAt).toLocaleString('zh-CN',{hour12:false})}`:'')}</span></div></div></div><details class="annotation-episodes"><summary><span>继承的 Episode</span><b>${episodes.length}</b><small>${stats.missingVideoCount?`${stats.missingVideoCount} 个缺少视频`:'视频全部匹配'}</small></summary><div class="table-scroll"><table class="module-table"><thead><tr><th>Episode</th><th>来源</th><th>类型</th><th>视频</th><th>质检</th><th>操作</th></tr></thead><tbody>${episodeRows||'<tr><td colspan="6"><div class="empty-inline">该范围暂无 Episode</div></td></tr>'}</tbody></table></div></details></section>`;
    return `<div class="annotation-workbench">${side}${main}</div>`;
  }
  function legacyAnnotationTemplate(){
    const list=extRead('embodiedAnnotations',[]),queue=annotationQueueStatus==='all'?list:list.filter(item=>item.status===annotationQueueStatus),selected=queue.find(item=>item.id===activeAnnotationId)||queue[0];activeAnnotationId=selected?.id||'';
    const standards=extRead('embodiedAnnotationStandards',{}),standard=selected?standards[selected.bundleId]||null:null;
    if(annotationContextId!==activeAnnotationId){annotationContextId=activeAnnotationId;annotationSegmentStart=null}
    const editable=Boolean(selected&&['待标注','标注中','已驳回'].includes(selected.status)&&can('标注编辑','资产管理')),reviewable=Boolean(selected&&selected.status==='待审核'&&can('标注审核','资产管理')),reopenable=Boolean(selected&&selected.status==='已通过'&&can('标注编辑','资产管理'));
    const counts={pending:list.filter(item=>['待标注','标注中'].includes(item.status)).length,review:list.filter(item=>item.status==='待审核').length,approved:list.filter(annotationIsApprovedComplete).length,rejected:list.filter(item=>item.status==='已驳回').length},canGenerate=can('标注编辑','资产管理');
    const generate=canGenerate?`[button class="btn" id="generateAnnotations"][i data-lucide="refresh-cw"][/i]同步 Episode[/button]`:'';
    const kpis=m(`[div class="ext-kpis"][div class="ext-kpi"][span]待标注 / 标注中[/span][b]${counts.pending}[/b][small]需要继续填写或修改[/small][/div][div class="ext-kpi"][span]待审核[/span][b]${counts.review}[/b][small]等待标注审核员确认[/small][/div][div class="ext-kpi"][span]有效通过[/span][b]${counts.approved}[/b][small]字段和动作分段完整[/small][/div][div class="ext-kpi"][span]已驳回[/span][b class="${counts.rejected?'danger':''}">${counts.rejected}[/b][small]需要修改后重新提交[/small][/div][/div]`);
    if(!selected)return `${kpis}${m(`[section class="panel"][div class="panel-head"][div][div class="panel-title"]Episode 标注[/div][div class="panel-sub"]质检完成后生成真实 Episode 任务</div>${generate}[/div][div class="empty-inline" style="padding:48px"]${list.length?'当前筛选条件下暂无标注任务。':'暂无标注任务。完成 Episode 质检后点击“同步 Episode”。'}[/div][/section]`)}`;
    const assets=getAssets(),trajectory=assets.find(item=>item.id===selected.assetId),videos=assets.filter(item=>item.bundleId===selected.bundleId&&item.bundleRole==='media'&&item.serverFile&&new RegExp(`episode_0*${selected.episodeIndex}(?:\\D|$)`,'i').test(item.relativePath||item.name)),video=videos[0],fps=annotationFpsCache[selected.id]||null,locked=!editable;
    const preview=videos.length?`[div][select class="filter-select" id="annotationVideoSelect" aria-label="视频机位" style="width:100%;margin-bottom:8px"]${videos.map(item=>`[option value="${escapeHtml(item.id)}"]${escapeHtml(item.relativePath||item.name)}[/option]`).join('')}[/select][video id="annotationVideo" class="episode-video" controls preload="metadata" playsinline src="/api/assets/${encodeURIComponent(video.id)}/media"][/video][div class="annotation-clock-row"][span id="annotationClock"]当前帧 --[/span][span id="annotationFpsLabel"]${fps?`${fps} FPS`:'帧率读取中…'}[/span][/div][/div]`:`[div class="episode-media-empty"][i data-lucide="video-off"][/i][b]该 Episode 暂无匹配视频[/b][small]检查 video 文件名中的 episode 编号；没有视频时不能按视频取帧[/small][/div]`;
    const standardInstruction=String(standard?.instruction||'').trim(),standardEditable=Boolean(selected&&can('标注编辑','资产管理')),bundleTotal=list.filter(item=>item.bundleId===selected.bundleId).length,standardAligned=standardInstruction?list.filter(item=>item.bundleId===selected.bundleId&&String(item.instruction||'').trim()===standardInstruction).length:0;
    const segments=(selected.segments||[]).map(item=>`${item.startFrame},${item.endFrame},${item.skill},${item.object||''}`).join('\n'),readonly=locked?' readonly':'',instructionReadonly=(locked||standardInstruction)?' readonly':'',noteReadonly=reviewable?'':' readonly',failureStyle=selected.outcome==='failure'?'':'color:#8a96a8';
    const actionButtons=editable?`[button class="btn" id="saveAnnotation"]保存草稿[/button][button class="btn primary" id="submitAnnotation"]提交审核[/button]`:reviewable?`[button class="btn danger" id="rejectAnnotation"]退回修改[/button][button class="btn success" id="approveAnnotation"]审核通过[/button]`:reopenable?`[button class="btn" id="reopenAnnotation"]重新打开[/button]`:'';
    const missingFields=annotationMissingFields(selected),statusHint=reviewable?'当前为只读审核视图：检查任务指令、结果和动作分段后通过或退回。':reopenable?(missingFields.length?`通过但证据不完整：缺少${missingFields.join('、')}。请重新打开补齐后重新提交审核。`:'该 Episode 已通过审核。如需修订，请先重新打开。'):editable?'保存草稿后可继续修改；提交审核后内容锁定。':'当前账号只能查看该标注。';
    const standardPanel=m(`[section class="panel annotation-standard-panel"][div class="panel-head"][div][div class="panel-title"]数据集标准标注[/div][div class="panel-sub"]${escapeHtml(selected.bundleName||selected.bundleId)} · ${standardInstruction?`${standardAligned}/${bundleTotal} 个 Episode 已使用统一指令`:'尚未设置统一指令'}[/div][/div]${standardEditable?`[button class="btn primary" id="applyAnnotationStandard"]应用标准到本数据集[/button]`:''}[/div][div class="ext-form"][label for="annotationStandardInstruction"]统一任务指令（本数据集全部 Episode 共用）[/label][textarea id="annotationStandardInstruction" placeholder="描述该数据集或任务的标准操作目标"${standardEditable?'':' readonly'}>${escapeHtml(standardInstruction)}</textarea][p]该指令是数据集级唯一来源，Episode 不能单独改写。应用后会同步本数据集全部 Episode，并保留各自的执行结果与动作分段；提交审核后仍按 Episode 证据复核。[/p][/div][/section]`);
    return `${kpis}${standardPanel}${m(`[div class="review-layout"][section class="panel"][div class="panel-head"][div][div class="panel-title"]${escapeHtml(selected.title)}[/div][div class="panel-sub"]${escapeHtml(selected.id)} · ${escapeHtml(trajectory?.relativePath||'轨迹缺失')}[/div][/div]${statusBadge(selected.status)}[/div][div class="annotation-status-strip"][div class="annotation-progress"><div style="width:${Math.max(0,Math.min(100,Number(selected.progress||0)))}%"></div></div><span>进度 ${Number(selected.progress||0)}%</span><small>${escapeHtml(statusHint)}</small></div][div style="padding:0 18px 16px"][div class="viewer" style="min-height:280px">${preview}[/div][/div][div class="ext-form"][label for="annotationInstruction"]任务指令${standardInstruction?'（继承数据集标准，只读）':''}</label][textarea id="annotationInstruction" placeholder="描述本次任务的实际目标"${instructionReadonly}>${escapeHtml(selected.instruction||standardInstruction||'')}</textarea][div class="form-row"][div][label for="annotationOutcome"]执行结果</label][select id="annotationOutcome"${locked?' disabled':''}][option value=""]未判定[/option][option value="success" ${selected.outcome==='success'?'selected':''}]成功[/option][option value="failure" ${selected.outcome==='failure'?'selected':''}]失败[/option][/select][/div][div][label for="annotationAssignee"]标注负责人</label][input id="annotationAssignee" class="input" value="${escapeHtml(selected.assignee==='未分配'?'':selected.assignee||'')}"${readonly} /][/div][/div][label for="annotationFailureReason" style="${failureStyle}"]失败原因（结果为失败时必填）[/label][textarea id="annotationFailureReason" placeholder="例如：未接触目标、抓取滑脱、对位偏差"${readonly}>${escapeHtml(selected.failureReason||'')}</textarea][div class="annotation-segment-builder"][div class="form-row"][div][label for="annotationSegmentSkill"]分段技能[/label][input id="annotationSegmentSkill" class="input" placeholder="抓取 / 对位 / 插入"${readonly} /][/div][div][label for="annotationSegmentObject"]操作对象[/label][input id="annotationSegmentObject" class="input" placeholder="线缆 / 卡扣"${readonly} /][/div][/div][div class="annotation-segment-tools"][button class="btn" id="annotationMarkStart" type="button"${editable?'':' disabled'}]记录当前帧为起点[/button][button class="btn primary" id="annotationAddSegment" type="button"${editable?'':' disabled'}]以当前帧结束并加入分段[/button][span id="annotationSegmentStart">${annotationSegmentStart==null?'未记录起点':`起点 ${annotationSegmentStart} 帧`}</span>[/div][/div][label for="annotationSegments"]动作分段（每行：开始帧,结束帧,技能,对象）[/label][textarea id="annotationSegments" placeholder="0,120,抓取,线缆"${readonly}>${escapeHtml(segments)}</textarea][label for="annotationTags"]标签（逗号分隔）[/label][input id="annotationTags" class="input" style="width:100%" value="${escapeHtml((selected.tags||[]).join('，'))}"${readonly} /][label for="reviewNote"]审核意见</label][textarea id="reviewNote" placeholder="退回时必填，通过时可填写复核结论"${noteReadonly}>${escapeHtml(selected.note||'')}</textarea][div class="annotation-record-meta"][span]标注人：${escapeHtml(selected.annotator||'--')}[/span][span]提交：${escapeHtml(selected.submittedAt?new Date(selected.submittedAt).toLocaleString('zh-CN',{hour12:false}):'--')}[/span][span]审核人：${escapeHtml(selected.reviewer||'--')}[/span][span]审核时间：${escapeHtml(selected.reviewedAt?new Date(selected.reviewedAt).toLocaleString('zh-CN',{hour12:false}):'--')}[/span][/div][div class="modal-foot" style="padding:13px 0 0">${actionButtons}[/div][/div][/section][section class="panel"][div class="panel-head"][div][div class="panel-title"]Episode 队列[/div][div class="panel-sub"]显示 ${queue.length} / ${list.length} 个真实任务[/div]${generate}[/div][div class="annotation-toolbar"][select class="filter-select" id="annotationQueueStatus" aria-label="标注状态筛选"][option value="all"${annotationQueueStatus==='all'?' selected':''}]全部状态（${list.length}）[/option]${['待标注','标注中','待审核','已通过','已驳回'].map(status=>`[option value="${status}"${annotationQueueStatus===status?' selected':''}]${status}（${list.filter(item=>item.status===status).length}）[/option]`).join('')}[/select][/div][div class="annotation-list"]${queue.length?queue.map(item=>annotationCard(item,selected.id)).join(''):m('[div class="empty-inline" style="padding:30px"]当前状态下没有标注任务[/div]')}[/div][/section][/div]`)}`;
  }
  function legacyAnnotationCard(item,selectedId){const missing=annotationMissingFields(item),warning=item.status==='已通过'&&missing.length?`通过但证据不完整：${missing.join('、')}`:'';return `[div class="annotation-card ${item.id===selectedId?'active':''}" data-annotation-id="${item.id}"][div][b]${escapeHtml(item.title)}[/b][p]${escapeHtml(item.episode)} · ${escapeHtml(item.assignee||'未分配')} · ${Number(item.progress||0)}%[/p]${warning?`[small class="annotation-warning"]${escapeHtml(warning)}[/small]`:''}[/div]${statusBadge(item.status)}[/div]`}
  function annotationFrameAt(video,annotationId){const fps=Number(annotationFpsCache[annotationId]||0);if(!fps||!video||!Number.isFinite(video.currentTime))return null;return Math.max(0,Math.floor(video.currentTime*fps))}
  function updateAnnotationClock(annotationId){const video=document.getElementById('annotationVideo'),node=document.getElementById('annotationClock'),frame=annotationFrameAt(video,annotationId);if(!node)return;if(!video||!Number.isFinite(video.currentTime)){node.textContent='当前帧 --';return}node.textContent=frame==null?`视频时间 ${video.currentTime.toFixed(2)} 秒 · 帧率未知`:`当前帧 ${frame} · ${video.currentTime.toFixed(2)} 秒`}
  async function loadAnnotationFps(annotation){if(!annotation)return null;if(annotationFpsCache[annotation.id])return annotationFpsCache[annotation.id];const label=document.getElementById('annotationFpsLabel'),meta=getAssets().find(asset=>asset.bundleId===annotation.bundleId&&asset.bundleRole==='meta'&&/meta[\\/]info\.json$/i.test(asset.relativePath||asset.name)&&asset.serverFile);if(!meta){if(label)label.textContent='FPS 不可用，请手工填写帧号';return null}try{const response=await fetch(`/api/assets/${encodeURIComponent(meta.id)}/file`,{cache:'no-store'});if(!response.ok)throw new Error('读取 info.json 失败');const info=await response.json(),fps=Number(info.fps);if(!Number.isFinite(fps)||fps<=0)throw new Error('info.json 未提供有效 fps');annotationFpsCache[annotation.id]=fps;if(label)label.textContent=`${fps} FPS`;updateAnnotationClock(annotation.id);return fps}catch(error){if(label)label.textContent='FPS 不可用，请手工填写帧号';console.warn('[annotation-fps]',error.message);return null}}
  function parseAnnotationSegments(value){const rows=String(value||'').split(/\r?\n/).map(row=>row.trim()).filter(Boolean);if(!rows.length)return[];return rows.map((row,index)=>{const [startFrame,endFrame,skill,object='']=row.split(',').map(item=>item.trim()),start=Number(startFrame),end=Number(endFrame);if(!Number.isInteger(start)||!Number.isInteger(end)||start<0||end<=start)throw new Error(`第 ${index+1} 个动作分段必须使用非负整数帧，且结束帧必须大于开始帧`);if(!skill)throw new Error(`第 ${index+1} 个动作分段缺少技能名称`);return{startFrame:start,endFrame:end,skill,object}})}
  async function applyDatasetStandard(annotation){
    const textarea=document.getElementById('annotationStandardInstruction'),instruction=textarea?.value.trim()||'',button=document.getElementById('applyAnnotationStandard');
    if(!instruction){showToast('请填写数据集统一任务指令');return}
    if(button){button.disabled=true;button.textContent='正在应用…'}
    try{const response=await fetch('/api/annotations/standard',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({bundleId:annotation.bundleId,instruction,user:authUser?.name||'当前用户'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'应用标准标注失败');extWrite('embodiedAnnotations',data.annotations||[]);extWrite('embodiedAnnotationStandards',data.annotationStandards||{});annotationQueueStatus='all';activeAnnotationId=annotation.id;moduleTemplates.annotation=annotationTemplate();showPage('annotation');showToast(data.updated?`标准标注已应用：更新 ${data.updated} 个 Episode${data.locked?`，其中 ${data.locked} 个锁定状态仅同步指令`:''}`:'标准标注已保存，所有 Episode 已一致')}catch(error){if(button){button.disabled=false;button.textContent='应用标准到本数据集'}showToast(error.message)}
  }
  function storeAnnotationResponse(data){extWrite('embodiedAnnotations',data.annotations||[]);extWrite('embodiedAnnotationStandards',data.annotationStandards||{});extWrite('embodiedAnnotationGroups',data.annotationGroups||[])}
  async function updateTaskAnnotation(groupKey,action,options={}){
    const silent=Boolean(options.silent),instruction=document.getElementById('annotationTaskInstruction')?.value.trim()||'',note=document.getElementById('taskAnnotationNote')?.value.trim()||'',statusNode=document.getElementById('annotationAutosaveStatus');
    if(['save','submit'].includes(action)&&!instruction){if(!silent)showToast('请填写任务指令');return false}
    if(action==='reject'&&!note){if(!silent)showToast('退回修改时必须填写审核意见');return false}
    if(annotationAutoSaveTimer){clearTimeout(annotationAutoSaveTimer);annotationAutoSaveTimer=null}
    const buttons=['saveTaskAnnotation','submitTaskAnnotation','approveTaskAnnotation','rejectTaskAnnotation','reopenTaskAnnotation'].map(id=>document.getElementById(id)).filter(Boolean);if(!silent)buttons.forEach(button=>button.disabled=true);
    try{const response=await fetch('/api/annotations/standard',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({groupKey,instruction,action,note,user:authUser?.name||'当前用户'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'任务指令更新失败');storeAnnotationResponse(data);annotationDraftDirty=false;annotationLastSavedAt=new Date().toLocaleTimeString('zh-CN',{hour12:false});if(silent){if(statusNode)statusNode.textContent=`已自动保存 ${annotationLastSavedAt}`;return true}activeAnnotationGroupKey=['submit','approve','reject'].includes(action)?nextAnnotationGroupKey(groupKey):groupKey;moduleTemplates.annotation=annotationTemplate();showPage('annotation');showToast(({save:'任务指令已保存',submit:'已提交并进入下一项',approve:'已通过并进入下一项',reject:'已退回并进入下一项',reopen:'任务指令已重新打开'})[action]||'任务指令已更新');return true}catch(error){if(silent){if(statusNode)statusNode.textContent='自动保存失败，请手动保存'}else{buttons.forEach(button=>button.disabled=false);showToast(error.message)}return false}
  }
  function scheduleAnnotationAutosave(groupKey){if(!groupKey||!can('标注编辑','资产管理'))return;annotationDraftDirty=true;const statusNode=document.getElementById('annotationAutosaveStatus');if(statusNode)statusNode.textContent='正在自动保存…';if(annotationAutoSaveTimer)clearTimeout(annotationAutoSaveTimer);annotationAutoSaveTimer=setTimeout(()=>{annotationAutoSaveTimer=null;updateTaskAnnotation(groupKey,'save',{silent:true})},900)}
  async function flushAnnotationDraft(){if(annotationAutoSaveTimer){clearTimeout(annotationAutoSaveTimer);annotationAutoSaveTimer=null}return annotationDraftDirty?updateTaskAnnotation(activeAnnotationGroupKey,'save',{silent:true}):true}
  function nextAnnotationGroupKey(currentKey){const groups=annotationGroupsLocal();return (groups.find(item=>item.key!==currentKey&&annotationIsEditableStatus(item))||groups.find(item=>item.key!==currentKey&&item.status==='待审核')||groups.find(item=>item.key===currentKey))?.key||currentKey}
  function renderAnnotationPage(){moduleTemplates.annotation=annotationTemplate();showPage('annotation')}
  function decorateAnnotationWorkbench(selected){
    const main=document.querySelector('.annotation-main');if(!main||!selected)return;
    const flow=selected.flow||annotationGroupFlowLocal(selected),head=main.querySelector('.annotation-main-head');
    if(head&&!main.querySelector('.annotation-flowbar'))head.insertAdjacentHTML('afterend',`<div class="annotation-flowbar"><span><small>原始格式</small><b>${escapeHtml(flow.source)}</b></span><i>→</i><span><small>处理中</small><b>${escapeHtml(selected.status)}</b></span><i>→</i><span><small>交付格式</small><b>${escapeHtml(flow.delivery)}</b></span></div>`);
    head?.querySelector('#nextAnnotationGroup')?.remove();
    const exceptions=annotationExceptionEpisodes(selected),canReview=can('标注审核','问题处置','资产管理'),actions=head?.querySelector('.row-actions');
    if(exceptions.length&&canReview&&actions&&!actions.querySelector('[data-exception-review-first]')){const pending=exceptions.find(item=>!item.review||item.review.decision!=='reviewed')||exceptions[0];actions.insertAdjacentHTML('afterbegin',`<button class="btn annotation-exception-btn" data-exception-review-first="${escapeHtml(pending.episode.id)}">异常复核 ${exceptions.length}</button>`)}
    const table=main.querySelector('.annotation-episodes table');if(table){const headers=table.querySelectorAll('thead th');if(headers.length>5)headers[headers.length-1].remove();table.querySelectorAll('tbody tr').forEach(row=>{const cells=row.querySelectorAll('td');if(cells.length<5)return;const view=cells[cells.length-1].querySelector('[data-open-annotation-episode]');if(view){view.className='btn-link';cells[0].prepend(view)}cells[cells.length-1].remove()})}
    const summary=main.querySelector('.annotation-episodes summary small');if(summary)summary.textContent=`${exceptions.length} 个异常记录${exceptions.filter(item=>item.review).length?` · ${exceptions.filter(item=>item.review).length} 个已复核`:''}`;
    const shortcut=main.querySelector('.annotation-editor-meta span:last-child');if(shortcut)shortcut.textContent='Ctrl/⌘ + Enter 提交并进入下一项';
  }
  function openExceptionReview(episodeId){
    const episode=getEpisodes().find(item=>item.id===episodeId);if(!episode)return;
    const asset=getAssets().find(item=>item.id===episode.assetId),groupKey=annotationGroupKeyOf({assetId:episode.assetId,bundleId:episode.bundleId,groupKey:asset?.taskId?`TASK:${asset.taskId}`:''}),group=annotationGroupsLocal().find(item=>item.key===groupKey);
    const videos=getAssets().filter(item=>item.bundleId===episode.bundleId&&item.bundleRole==='media'&&item.serverFile&&new RegExp(`episode_0*${episode.episodeIndex}(?:\\D|$)`,'i').test(item.relativePath||item.name));
    const previewState=episodePreviewStates.get(episode.assetId),generatedPreview=isSequenceAsset(asset)||isUmiSessionAsset(asset);
    if(generatedPreview&&!previewState){refreshEpisodePreviewStates(false).then(()=>{if(episodePreviewStates.has(episode.assetId))openExceptionReview(episodeId)});return}
    const issues=extRead('embodiedIssues',[]).filter(issue=>issue.assetId===episode.assetId&&issue.status!=='已关闭'),reasons=annotationEpisodeExceptionReasons(episode,group),latest=annotationLatestExceptionReview(episode.assetId),canReview=can('标注审核','问题处置','资产管理');
    let dialog=document.getElementById('exceptionReviewDialog');if(!dialog){dialog=document.createElement('div');dialog.id='exceptionReviewDialog';dialog.className='search-dialog';document.body.appendChild(dialog)}
    const media=generatedPreview?episodePreviewMarkup(episode,asset,videos):videos.length?`<div class="exception-video"><select class="filter-select" id="exceptionVideoSelect" aria-label="视频机位">${videos.map(item=>`<option value="${escapeHtml(item.id)}">${escapeHtml(item.relativePath||item.name)}</option>`).join('')}</select><video id="exceptionVideo" controls preload="metadata" playsinline src="/api/assets/${encodeURIComponent(videos[0].id)}/media"></video></div>`:'<div class="episode-media-empty"><i data-lucide="video-off"></i><b>没有匹配视频</b><small>该独立媒体包没有与 Episode 编号对应的视频文件</small></div>';
    const issueRows=issues.length?issues.map(issue=>`<label class="exception-issue"><input type="checkbox" data-exception-issue="${escapeHtml(issue.id)}"${!latest||!latest.issueIds?.length||latest.issueIds.includes(issue.id)?' checked':''}><span><b>${escapeHtml(issue.metric||'质量问题')}</b><small>${escapeHtml(issue.detail||issue.resolution||'')}</small></span><em>${escapeHtml(issue.level||'中')}</em></label>`).join(''):'<div class="empty-inline" style="padding:18px">当前没有未关闭问题</div>';
    const reasonHtml=reasons.map(reason=>`<span>${escapeHtml(reason)}</span>`).join(''),mediaCount=generatedPreview?(previewState?.preview?.cameras?.length?`${previewState.preview.cameras.length} 路内嵌`:'内嵌待生成'):String(videos.length),summaryHtml=`<div class="exception-summary"><div><span>质检状态</span><b>${escapeHtml(episode.status)}</b></div><div><span>匹配视频</span><b>${escapeHtml(mediaCount)}</b></div><div><span>未关闭问题</span><b>${issues.length}</b></div><div><span>标准状态</span><b>${escapeHtml(group?.status||'--')}</b></div></div>`;
    const footer=canReview?`<button class="btn" data-close-exception-review>取消</button><button class="btn danger" id="exceptionReviewBlocked">确认异常</button><button class="btn primary" id="exceptionReviewDone">复核完成</button>`:'<button class="btn" data-close-exception-review>关闭</button>';
    dialog.innerHTML=`<div class="search-box exception-review-box"><div class="popover-head"><div><span>异常复核 · ${escapeHtml(episode.id)}</span><small>只记录人工结论，不自动关闭问题或放宽验收门禁</small></div><button class="close" data-close-exception-review aria-label="关闭">×</button></div><div class="exception-review-content"><div class="exception-review-hero"><div><div class="annotation-eyebrow">${escapeHtml(episode.bundleId)} · EP ${episode.episodeIndex}</div><div class="panel-title">${escapeHtml(episode.id)}</div><div class="panel-sub">${escapeHtml(asset?.relativePath||'')}</div></div><div class="row-actions">${statusBadge(episode.status)}${latest?`<span class="status ${latest.decision==='blocked'?'high':'low'}">${escapeHtml(latest.reviewStatus)}</span>`:''}</div></div><div class="exception-reasons">${reasonHtml}</div><div class="exception-review-grid"><div>${media}</div><div>${summaryHtml}<label>问题定位</label><div class="exception-issue-list">${issueRows}</div><label for="exceptionReviewTags">人工标签</label><input id="exceptionReviewTags" class="input" style="width:100%" value="${escapeHtml((latest?.tags||[]).join('，'))}" placeholder="例如：需补视频、异常确认、复采" /><label for="exceptionReviewNote">复核意见${canReview?'（确认异常时必填）':''}</label><textarea id="exceptionReviewNote" placeholder="说明复核依据、缺失证据或后续处理要求"${canReview?'':' readonly'}>${escapeHtml(latest?.note||'')}</textarea>${latest?`<div class="annotation-record-meta"><span>最近复核：${escapeHtml(latest.reviewedBy||'--')}</span><span>${escapeHtml(new Date(latest.reviewedAt).toLocaleString('zh-CN',{hour12:false}))}</span></div>`:''}</div></div></div><div class="modal-foot exception-review-foot"><span>复核完成不会自动关闭质量问题；需在问题中心补齐证据并复检。</span><div>${footer}</div></div></div>`;
    dialog.classList.add('show');lucide.createIcons();
    const close=()=>dialog.classList.remove('show');dialog.onclick=event=>{if(event.target===dialog)close()};dialog.querySelectorAll('[data-close-exception-review]').forEach(button=>button.onclick=close);
    const videoSelect=dialog.querySelector('#exceptionVideoSelect');if(videoSelect)videoSelect.onchange=()=>{const player=dialog.querySelector('#exceptionVideo');player.src=`/api/assets/${encodeURIComponent(videoSelect.value)}/media`;player.load()};
    dialog.querySelector('#episodePreviewGenerate')?.addEventListener('click',()=>{const button=dialog.querySelector('#episodePreviewGenerate');button.disabled=true;requestEpisodePreview(episode.assetId,false,episode.id)});
    bindEpisodePreviewControls(dialog,episode);
    async function submitReview(decision){
      const note=dialog.querySelector('#exceptionReviewNote')?.value.trim()||'';if(decision==='blocked'&&!note){showToast('确认异常时必须填写复核意见');dialog.querySelector('#exceptionReviewNote')?.focus();return}
      const tags=(dialog.querySelector('#exceptionReviewTags')?.value||'').split(/[，,]/).map(item=>item.trim()).filter(Boolean),issueIds=[...dialog.querySelectorAll('[data-exception-issue]:checked')].map(item=>item.dataset.exceptionIssue),buttons=['exceptionReviewDone','exceptionReviewBlocked'].map(id=>dialog.querySelector(`#${id}`)).filter(Boolean);buttons.forEach(button=>button.disabled=true);
      try{const response=await fetch('/api/exceptions/review',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({assetId:episode.assetId,decision,note,tags,issueIds})}),data=await response.json();if(!response.ok)throw new Error(data.error||'异常复核保存失败');extWrite('embodiedExceptionReviews',data.exceptionReviews||[]);close();renderAnnotationPage();showToast(decision==='reviewed'?'异常复核结论已记录':'异常已确认，请在问题中心继续处理证据')}catch(error){buttons.forEach(button=>button.disabled=false);showToast(error.message)}
    }
    const done=dialog.querySelector('#exceptionReviewDone'),blocked=dialog.querySelector('#exceptionReviewBlocked');if(done)done.onclick=()=>submitReview('reviewed');if(blocked)blocked.onclick=()=>submitReview('blocked');
  }
  function bindAnnotation(){
    refreshEpisodePreviewStates(true);
    const rerender=async()=>{await flushAnnotationDraft();renderAnnotationPage()};
    const scope=document.getElementById('annotationScopeFilter');if(scope)scope.onchange=async()=>{await flushAnnotationDraft();annotationScopeFilter=scope.value;renderAnnotationPage()};
    const filter=document.getElementById('annotationQueueStatus');if(filter)filter.onchange=async()=>{await flushAnnotationDraft();annotationQueueStatus=filter.value;renderAnnotationPage()};
    const search=document.getElementById('annotationSearch');if(search){let timer=null;search.oninput=()=>{annotationSearch=search.value;if(timer)clearTimeout(timer);timer=setTimeout(async()=>{await flushAnnotationDraft();renderAnnotationPage();const next=document.getElementById('annotationSearch');if(next){next.focus();next.setSelectionRange(next.value.length,next.value.length)}},250)}}
    document.querySelectorAll('[data-annotation-group-key]').forEach(card=>card.onclick=async event=>{if(event.target.closest('[data-annotation-select]'))return;await flushAnnotationDraft();activeAnnotationGroupKey=card.dataset.annotationGroupKey;renderAnnotationPage()});
    document.querySelectorAll('[data-annotation-select]').forEach(input=>input.onchange=async()=>{await flushAnnotationDraft();if(input.checked)annotationBatchSelection.add(input.dataset.annotationSelect);else annotationBatchSelection.delete(input.dataset.annotationSelect);renderAnnotationPage()});
    document.querySelectorAll('[data-open-annotation-episode]').forEach(button=>button.onclick=()=>openEpisode(button.dataset.openAnnotationEpisode));
    const next=document.getElementById('nextAnnotationGroup');if(next)next.onclick=async()=>{await flushAnnotationDraft();activeAnnotationGroupKey=next.dataset.nextAnnotationGroup;renderAnnotationPage()};
    const selectBatch=document.getElementById('selectAnnotationBatch');if(selectBatch)selectBatch.onclick=async()=>{await flushAnnotationDraft();const visible=[...document.querySelectorAll('[data-annotation-select]')].map(input=>input.dataset.annotationSelect);annotationBatchSelection=new Set([...annotationBatchSelection,...visible]);renderAnnotationPage()};
    const submitBatch=document.getElementById('submitAnnotationBatch');if(submitBatch)submitBatch.onclick=async()=>{const keys=[...annotationBatchSelection];if(!keys.length){showToast('请先选择要提交的范围');return}submitBatch.disabled=true;submitBatch.textContent='正在提交…';try{const response=await fetch('/api/annotations/batch',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({groupKeys:keys,user:authUser?.name||'当前用户'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'批量提交失败');storeAnnotationResponse(data);annotationBatchSelection.clear();renderAnnotationPage();showToast(`已提交 ${data.submitted?.length||0} 个范围${data.skipped?.length?`，跳过 ${data.skipped.length} 个`:''}${data.skipped?.[0]?`：${data.skipped[0].reason}`:''}`)}catch(error){submitBatch.disabled=false;submitBatch.textContent='批量提交审核';showToast(error.message)}};
    const generate=document.getElementById('generateAnnotations');if(generate)generate.onclick=async()=>{generate.disabled=true;try{const response=await fetch('/api/annotations/generate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({user:authUser?.name||'当前用户'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'生成任务失败');storeAnnotationResponse(data);renderAnnotationPage();showToast(data.created?`已同步 ${data.created} 个 Episode 到任务指令`:'没有新增的已完成质检 Episode')}catch(error){showToast(error.message)}finally{generate.disabled=false}};
    const selected=annotationGroupsLocal().find(item=>item.key===activeAnnotationGroupKey);if(!selected)return;
    decorateAnnotationWorkbench(selected);
    document.querySelectorAll('[data-exception-review],[data-exception-review-first]').forEach(button=>button.onclick=()=>openExceptionReview(button.dataset.exceptionReview||button.dataset.exceptionReviewFirst));
    const instruction=document.getElementById('annotationTaskInstruction');if(instruction){instruction.addEventListener('input',()=>scheduleAnnotationAutosave(selected.key));instruction.addEventListener('keydown',event=>{if((event.ctrlKey||event.metaKey)&&event.key==='Enter'&&annotationIsEditableStatus(selected)){event.preventDefault();updateTaskAnnotation(selected.key,'submit')}else if(event.altKey&&event.key==='ArrowDown'&&next){event.preventDefault();next.click()}})}
    document.getElementById('saveTaskAnnotation')?.addEventListener('click',()=>updateTaskAnnotation(selected.key,'save'));
    document.getElementById('submitTaskAnnotation')?.addEventListener('click',()=>updateTaskAnnotation(selected.key,'submit'));
    document.getElementById('approveTaskAnnotation')?.addEventListener('click',()=>updateTaskAnnotation(selected.key,'approve'));
    document.getElementById('rejectTaskAnnotation')?.addEventListener('click',()=>updateTaskAnnotation(selected.key,'reject'));
    document.getElementById('reopenTaskAnnotation')?.addEventListener('click',()=>updateTaskAnnotation(selected.key,'reopen'));
  }
  function legacyBindAnnotation(){
    const filter=document.getElementById('annotationQueueStatus');if(filter)filter.onchange=()=>{annotationQueueStatus=filter.value;moduleTemplates.annotation=annotationTemplate();showPage('annotation')};
    const generate=document.getElementById('generateAnnotations');if(generate)generate.onclick=async()=>{generate.disabled=true;try{const response=await fetch('/api/annotations/generate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({user:authUser?.name||'当前用户'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'生成任务失败');extWrite('embodiedAnnotations',data.annotations||[]);extWrite('embodiedAnnotationStandards',data.annotationStandards||extRead('embodiedAnnotationStandards',{}));activeAnnotationId=data.annotations?.[0]?.id||'';moduleTemplates.annotation=annotationTemplate();showPage('annotation');showToast(data.created?`已生成 ${data.created} 个 Episode 标注任务`:'没有新增的已完成质检 Episode')}catch(error){showToast(error.message)}finally{generate.disabled=false}};
    const selected=extRead('embodiedAnnotations',[]).find(item=>item.id===activeAnnotationId);if(!selected)return;
    const applyStandard=document.getElementById('applyAnnotationStandard');if(applyStandard)applyStandard.onclick=()=>applyDatasetStandard(selected);
    const video=document.getElementById('annotationVideo'),videoSelect=document.getElementById('annotationVideoSelect'),updateClock=()=>updateAnnotationClock(selected.id);
    if(video){video.addEventListener('timeupdate',updateClock);video.addEventListener('loadedmetadata',updateClock)}
    if(videoSelect)videoSelect.onchange=()=>{if(!video)return;video.src=`/api/assets/${encodeURIComponent(videoSelect.value)}/media`;video.load();updateClock()};
    loadAnnotationFps(selected).then(updateClock);
    const editable=['待标注','标注中','已驳回'].includes(selected.status)&&can('标注编辑','资产管理'),markStart=document.getElementById('annotationMarkStart'),addSegment=document.getElementById('annotationAddSegment');
    if(markStart)markStart.onclick=()=>{const frame=annotationFrameAt(video,selected.id);if(frame==null){showToast('尚未读取到 FPS，不能按视频取帧');return}annotationSegmentStart=frame;const label=document.getElementById('annotationSegmentStart');if(label)label.textContent=`起点 ${frame} 帧`;showToast(`已记录起点：第 ${frame} 帧`)};
    if(addSegment)addSegment.onclick=()=>{if(!editable)return;const start=annotationSegmentStart,end=annotationFrameAt(video,selected.id);if(start==null){showToast('请先播放视频并记录分段起点');return}if(end==null){showToast('尚未读取到 FPS，不能按视频取帧');return}if(end<=start){showToast('结束帧必须晚于起点，请继续播放后再添加');return}const skill=document.getElementById('annotationSegmentSkill')?.value.trim(),object=document.getElementById('annotationSegmentObject')?.value.trim()||'',textarea=document.getElementById('annotationSegments');if(!skill){showToast('请填写分段技能，例如抓取、对位或插入');return}const rows=textarea.value.trim();textarea.value=`${rows?`${rows}\n`:''}${start},${end},${skill},${object}`;annotationSegmentStart=null;const label=document.getElementById('annotationSegmentStart');if(label)label.textContent='未记录起点';showToast(`已加入动作分段：${start}–${end} 帧`);textarea.focus()};
    const actions={saveAnnotation:'save',submitAnnotation:'submit',approveAnnotation:'approve',rejectAnnotation:'reject',reopenAnnotation:'reopen'};Object.entries(actions).forEach(([id,action])=>{const button=document.getElementById(id);if(button)button.onclick=()=>updateAnnotation(selected.id,action)});
  }
  async function updateAnnotation(id,action){
    const note=document.getElementById('reviewNote')?.value.trim()||'';
    if(action==='reject'&&!note){showToast('退回修改时必须填写审核意见');return}
    const payload={id,action,note,user:authUser?.name||'当前用户'};
    if(['save','submit'].includes(action)){
      let segments=[];try{segments=parseAnnotationSegments(document.getElementById('annotationSegments')?.value||'')}catch(error){showToast(error.message);return}
      const instruction=document.getElementById('annotationInstruction')?.value.trim()||'',outcome=document.getElementById('annotationOutcome')?.value||'',failureReason=document.getElementById('annotationFailureReason')?.value.trim()||'',assignee=document.getElementById('annotationAssignee')?.value.trim()||'',tags=(document.getElementById('annotationTags')?.value||'').split(/[，,]/).map(item=>item.trim()).filter(Boolean);
      if(action==='submit'){const missing=annotationMissingFields({instruction,outcome,failureReason,segments});if(missing.length){showToast(`标注尚未完成：请补充${missing.join('、')}`);return}}
      Object.assign(payload,{instruction,outcome,failureReason,segments,assignee,tags});
    }
    const buttons=['saveAnnotation','submitAnnotation','approveAnnotation','rejectAnnotation','reopenAnnotation'].map(buttonId=>document.getElementById(buttonId)).filter(Boolean);buttons.forEach(button=>button.disabled=true);
    try{const response=await fetch('/api/annotations/update',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}),data=await response.json();if(!response.ok)throw new Error(data.error||'标注保存失败');extWrite('embodiedAnnotations',data.annotations||[]);extWrite('embodiedAnnotationStandards',data.annotationStandards||extRead('embodiedAnnotationStandards',{}));activeAnnotationId=id;moduleTemplates.annotation=annotationTemplate();showPage('annotation');showToast(({save:'标注草稿已保存',submit:'标注已提交审核',approve:'标注审核通过',reject:'标注已退回修改',reopen:'标注已重新打开'})[action]||'标注已更新')}catch(error){buttons.forEach(button=>button.disabled=false);showToast(error.message)}
  }
  function logicalEpisodeCount(assets){return assets.filter(isLogicalEpisodeAsset).length}
  function exportJobForBundle(jobs,bundleId){return bundleId?jobs.find(job=>job.batchId===bundleId||(job.batchIds||[]).includes(bundleId)):null}
  function exportsTemplate(){
    const jobs=extRead('embodiedExports',[]),snapshot=qualityHealthSnapshot(),packages=packageHealthRows(snapshot),acceptedRows=packages.filter(item=>item.status==='已验收'&&item.ready);
    if(!activeExportBundleId||!acceptedRows.some(item=>item.id===activeExportBundleId))activeExportBundleId=acceptedRows[0]?.id||'';
    const selected=acceptedRows.find(item=>item.id===activeExportBundleId)||null,issues=snapshot.openIssues,blocked=new Set(issues.filter(item=>item.status!=='已关闭').map(item=>item.assetId)),batchAssets=selected?.files||[],eligible=batchAssets.filter(item=>item.serverFile&&item.status==='已通过'&&!blocked.has(item.id)),episodeCount=logicalEpisodeCount(eligible),existing=exportJobForBundle(jobs,selected?.id),batchOptions=acceptedRows.length?acceptedRows.map(item=>`<option value="${escapeHtml(item.id)}"${item.id===activeExportBundleId?' selected':''}>${escapeHtml(item.name)} · ${item.episodeCount} 条数据 / ${item.files.length} 个文件</option>`).join(''):'<option value="">暂无可交付批次</option>';
    const allPackagesOptions=packages.length?packages.map(item=>`<option value="${escapeHtml(item.id)}"${item.id===(activeExportBundleId||packages[0]?.id)?' selected':''}>${escapeHtml(item.name)} · ${escapeHtml(item.status)}</option>`).join(''):'<option value="">暂无批次</option>';
    return `<div class="ext-grid"><section class="panel"><div class="panel-head"><div><div class="panel-title">格式转换与交付</div><div class="panel-sub">V6 · LeRobot v3.0 训练交付，同时保留 MCAP 和 Zarr 交换格式</div></div></div><div class="ext-form"><label for="exportBatch">生产批次</label><select class="select" id="exportBatch" style="width:100%">${batchOptions}</select><label for="exportName">交付包名称</label><input class="input" style="width:100%" id="exportName" value="Embodied-Quality-Release" /><label for="deliveryFormat">目标格式</label><select class="select" id="deliveryFormat" style="width:100%"><option value="lerobot">LeRobot v3.0 · 训练交付</option><option value="mcap">MCAP · JSON 轨迹 + 原视频</option><option value="zarr">Zarr v2 · 列数组 + 原视频</option></select><p id="deliveryFormatNote"></p><p>${selected?`${episodeCountLabel(selected)} · ${existing?"已有基础交付记录，可追加格式":"验收已通过"}`:"请先完成批次验收"}</p><p id="deliveryProgress" role="status" aria-live="polite"></p><div class="modal-foot" style="padding:16px 0 0"><button class="btn primary" id="createExport"${selected?"":" disabled"}>转换并打包</button></div></div></section><section class="panel"><div class="panel-head"><div><div class="panel-title">交付门禁</div><div class="panel-sub">原文件、质检、任务指令和批次验收全部满足后转换</div></div></div><div class="check-list">${gateMarkup("已存原文件",batchAssets.filter(item=>item.serverFile).length,batchAssets.length,"hard-drive")}${gateMarkup("质检通过",batchAssets.filter(item=>item.serverFile&&item.status==="已通过"&&!blocked.has(item.id)).length,batchAssets.length,"shield-check")}${gateMarkup("可交付数据",episodeCount,selected?.episodeCount||0,"package-check")}</div></section></div>
    <section class="p23-card" id="conversionProfilePanel">
      <div class="p23-head"><div><h3>参数化转换发布方案与发布前预检（Preflight）</h3><small>支持 S/A 质量分层筛选、按时间轴片段切分、尾部处理策略与发布前一键预检（支持任意批次演练）</small></div><div class="row-actions"><button class="btn" id="preflightSaveProfile" type="button">保存为新方案</button><button class="btn primary" id="preflightRunBtn" type="button"${packages.length?'':' disabled'}>预检所选批次</button></div></div>
      <div class="p23-row-form">
        <div class="field"><label>预检批次</label><select class="select" id="preflightBundleSelect">${allPackagesOptions}</select></div>
        <div class="field"><label>发布方案预设</label><select class="select" id="preflightProfileSelect"><option value="PROF-SA-STRICT">加载方案中…</option></select></div>
        <div class="field"><label>质检策略</label><select class="select" id="preflightQcPolicy"><option value="all_passed">整批完成质检</option><option value="passed_only">仅取当前已通过</option><option value="skip_qc">免质检演练</option></select></div>
        <div class="field"><label>片段输出模式</label><select class="select" id="preflightSegMode"><option value="full">原始整条 Episode</option><option value="bounds_only">按有效边界裁剪</option><option value="split_segments">按片段拆分训练子条</option></select></div>
        <div class="field"><label>尾部片段处理</label><select class="select" id="preflightTailPolicy"><option value="keep">保留尾部</option><option value="inherit">并入前一段</option><option value="discard">丢弃尾部</option></select></div>
      </div>
      <div style="display:flex;gap:14px;flex-wrap:wrap;font-size:12px">
        <label><input type="checkbox" name="preflightTier" value="S" checked /> 纳入 S 精选</label>
        <label><input type="checkbox" name="preflightTier" value="A" checked /> 纳入 A 普通</label>
        <label><input type="checkbox" name="preflightTier" value="ungraded" checked /> 纳入未定级</label>
        <label><input type="checkbox" name="preflightTier" value="fail" /> 包含不通过</label>
      </div>
      <div id="preflightResultBox" class="ops-note" style="margin:0">选择方案参数后点击“预检所选批次”，实时计算入围条数、输出帧数、阻断项与目标交付路径。</div>
    </section>
    <section class="panel" style="margin-top:17px"><div class="panel-head"><div><div class="panel-title">多格式交付记录</div><div class="panel-sub">同一批次一份记录，每种格式保留独立产物、校验证据和 SHA-256</div></div><button class="btn" id="exportManifest"><i data-lucide="file-down"></i>导出记录 CSV</button></div><div class="table-scroll"><table class="module-table"><thead><tr><th>编号</th><th>批次 / 名称</th><th>数据条数</th><th>文件数</th><th>创建时间</th><th>格式 / 校验</th><th>下载</th></tr></thead><tbody>${jobs.length?jobs.map(exportRow).join(""):'<tr><td colspan="7"><div class="empty-inline">尚无交付记录</div></td></tr>'}</tbody></table></div></section>`;
  }
  function exportRow(job){
    const outputs=Object.entries(job.conversions||{}).filter(([,output])=>output.ok&&output.current!==false&&output.independentVerification?.ok);
    const lerobotVerified=job.conversions?.lerobot?.ok&&job.conversions.lerobot.independentVerification?.officialVerification==='passed';
    const downloads=outputs.map(([format,output])=>`<a class="btn" href="/api/exports/${encodeURIComponent(job.id)}/package?format=${encodeURIComponent(format)}" download title="SHA-256: ${escapeHtml(output.archiveSha256||'')}">${escapeHtml(format.toUpperCase())} ZIP</a>`).join(' ');
    return `<tr><td>${escapeHtml(job.id)}</td><td><b>${escapeHtml(job.batchName||job.name||'--')}</b><br><small>${escapeHtml(job.name||'')}</small></td><td>${Number(job.episodeCount||0)}</td><td>${Number(job.fileCount||job.assetCount||0)}</td><td>${escapeHtml(job.createdAt?new Date(job.createdAt).toLocaleString('zh-CN',{hour12:false}):'--')}</td><td>${escapeHtml(outputs.length?outputs.map(([format])=>format.toUpperCase()).join(' / '):job.format||'LeRobot v3.0')}<br><small>${lerobotVerified?'官方 LeRobot 0.4.4 加载、帧解码与 DataLoader 冒烟通过':outputs.length?'已独立回读、完整解码视频；非 LeRobot 产物不代表训练框架兼容':'基础交付目录已生成，需转换并独立校验'}</small></td><td><div class="row-actions" style="flex-wrap:wrap">${downloads}<a class="btn" href="/api/exports/${encodeURIComponent(job.id)}/download" download>Manifest</a>${Number(job.annotationCount||0)?` <a class="btn" href="/api/exports/${encodeURIComponent(job.id)}/annotations" download>标注 JSONL</a>`:''}</div></td></tr>`
  }
  function bindExports(){
    const packages=packageHealthRows(qualityHealthSnapshot()),selected=packages.find(item=>item.id===activeExportBundleId&&item.status==='已验收'&&item.ready),existing=exportJobForBundle(extRead('embodiedExports',[]),selected?.id),button=document.getElementById('createExport'),batch=document.getElementById('exportBatch');
    if(batch)batch.onchange=()=>{activeExportBundleId=batch.value;moduleTemplates.exports=exportsTemplate();showPage('exports')};
    document.getElementById('pageDesc').textContent='按 V6 流程生成 LeRobot v3.0、MCAP 或 Zarr 交付包，查看官方加载与独立校验证据并下载 ZIP。';
    const selector=document.getElementById('deliveryFormat'),labels={lerobot:'LeRobot v3.0',mcap:'MCAP',zarr:'Zarr v2'};
    const update=()=>{const done=(existing?.conversions?.[activeDeliveryFormat]?.ok&&existing.conversions[activeDeliveryFormat].current!==false);button.disabled=!selected;button.textContent=done?'检查并复用已验证产物':`转换并打包 ${labels[activeDeliveryFormat]}`;document.getElementById('deliveryFormatNote').textContent=activeDeliveryFormat==='mcap'?'MCAP 使用 JSON 轨迹消息；原视频随 ZIP 保留，通过相对路径关联。此格式不包含 ROS 消息或解码后图像话题。':activeDeliveryFormat==='zarr'?'按 Episode 保存 Zarr v2 列数组，原视频与审核后的任务指令随 ZIP 保留。':'转换为官方 LeRobot v3.0，加载 Dataset、读取首中末视频帧并执行 DataLoader 冒烟；通过后才标记为训练交付可用。'};
    if(selector){selector.value=activeDeliveryFormat;selector.onchange=()=>{activeDeliveryFormat=selector.value;update()};update()}
    document.querySelectorAll('[data-export-content]').forEach(button=>button.onclick=()=>button.classList.toggle('selected'));
    if(button)button.onclick=async()=>{
      const name=document.getElementById('exportName').value.trim(),format=activeDeliveryFormat,progress=document.getElementById('deliveryProgress');
      if(!selected||!name){showToast('请选择已验收批次并填写交付包名称');return}
      button.disabled=true;selector.disabled=true;button.setAttribute('aria-busy','true');
      try{
        let job=existing;
        if(!job){progress.textContent='正在建立基础交付目录…';const response=await fetch('/api/exports',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,format:'LeRobot',bundleId:selected.id,assetIds:selected.files.map(asset=>asset.id)})}),data=await response.json();if(!response.ok)throw new Error(data.error);job=data.job;extWrite('embodiedExports',data.exports||[])}
        progress.textContent=`正在转换 ${labels[format]}，随后执行独立回读${format==='lerobot'?'、官方 Dataset 加载和 DataLoader 冒烟':''}并打包；大批次可能需要较长时间…`;
        const response=await fetch('/api/exports/convert',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:job.id,format})}),data=await response.json();if(!response.ok)throw new Error(data.error||'格式转换失败');
        extWrite('embodiedExports',data.exports||[]);await syncServerState();moduleTemplates.exports=exportsTemplate();showPage('exports');showToast(`${labels[format]} ${data.duplicate?'已复用验证产物':'转换与验证完成'}，可在下方下载 ZIP`)
      }catch(error){progress.textContent=error.message;showToast(error.message)}finally{button.disabled=false;selector.disabled=false;button.removeAttribute('aria-busy')}
    };
    const exportManifest=document.getElementById('exportManifest');if(exportManifest)exportManifest.onclick=()=>downloadCsv('export-jobs.csv',extRead('embodiedExports',[]));
    const profSelect=document.getElementById('preflightProfileSelect'),pfBtn=document.getElementById('preflightRunBtn'),pfSave=document.getElementById('preflightSaveProfile'),pfResult=document.getElementById('preflightResultBox');
    let loadedProfiles=[];
    const applyProfileToForm=prof=>{
      if(!prof)return;
      const setVal=(id,v)=>{const el=document.getElementById(id);if(el)el.value=v};
      setVal('preflightQcPolicy',prof.qcPolicy||'all_passed');
      setVal('preflightSegMode',prof.segmentMode||'full');
      setVal('preflightTailPolicy',prof.tailPolicy||'keep');
      const set=new Set(prof.qualityTiers||['S','A','ungraded']);
      document.querySelectorAll('input[name="preflightTier"]').forEach(box=>{box.checked=set.has(box.value)});
    };
    const readInlineProfile=nameFallback=>{
      const tiers=[...document.querySelectorAll('input[name="preflightTier"]:checked')].map(b=>b.value);
      return {
        name:nameFallback||'当前自定义方案',
        qcPolicy:document.getElementById('preflightQcPolicy')?.value||'all_passed',
        qualityTiers:tiers.length?tiers:['S','A'],
        segmentMode:document.getElementById('preflightSegMode')?.value||'full',
        keepLabels:['success','intermediate','tail'],
        tailPolicy:document.getElementById('preflightTailPolicy')?.value||'keep',
        includeFailed:tiers.includes('fail'),
        targetFormat:'LeRobot v3.0',
      };
    };
    if(profSelect){
      rawFetch('/api/conversion-profiles',{cache:'no-store'}).then(r=>r.json()).then(d=>{
        loadedProfiles=d?.profiles||[];
        profSelect.innerHTML=loadedProfiles.map(p=>`<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('');
        if(loadedProfiles[0])applyProfileToForm(loadedProfiles[0]);
      }).catch(()=>{});
      profSelect.onchange=()=>applyProfileToForm(loadedProfiles.find(p=>p.id===profSelect.value));
    }
    if(pfSave){
      pfSave.onclick=async()=>{
        const name=prompt('输入新转换发布方案名称：','自定义发布方案');if(!name||!name.trim())return;
        pfSave.disabled=true;
        try{
          const resp=await rawFetch('/api/conversion-profiles',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(readInlineProfile(name.trim()))}),data=await resp.json();
          if(!resp.ok||data.ok!==true)throw new Error(data.error||'方案保存失败');
          loadedProfiles=data.profiles||[];
          if(profSelect){profSelect.innerHTML=loadedProfiles.map(p=>`<option value="${escapeHtml(p.id)}"${p.id===data.profile.id?' selected':''}>${escapeHtml(p.name)}</option>`).join('')}
          showToast(`方案「${data.profile.name}」已保存`);
        }catch(error){showToast(error.message)}finally{pfSave.disabled=false}
      };
    }
    if(pfBtn){
      pfBtn.onclick=async()=>{
        const bundleId=document.getElementById('preflightBundleSelect')?.value;if(!bundleId)return;
        pfBtn.disabled=true;pfBtn.textContent='预检中…';
        try{
          const resp=await rawFetch(`/api/bundles/${encodeURIComponent(bundleId)}/preflight`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({profile:readInlineProfile(profSelect?.selectedOptions?.[0]?.textContent||'发布预检')})}),data=await resp.json();
          if(!resp.ok||data.ok!==true)throw new Error(data.error||'发布预检失败');
          const s=data.summary||{};
          const blocks=(data.blockers||[]).map(b=>`<div class="p23-alert critical">阻断：${escapeHtml(b)}</div>`).join('');
          const warns=(data.warnings||[]).map(w=>`<div class="p23-alert">提示：${escapeHtml(w)}</div>`).join('');
          pfResult.innerHTML=`<div class="p23-grid"><div class="p23-stat"><span>预检结论</span><b style="color:${data.ready?'#16a34a':'#dc2626'}">${data.ready?'可发布':'存在阻断'}</b></div><div class="p23-stat"><span>入围 / 排除 Episode</span><b>${s.eligibleEpisodes} / ${s.excludedEpisodes}</b></div><div class="p23-stat"><span>预计输出帧数</span><b>${s.estimatedOutputFrames} / ${s.totalFrames}</b></div><div class="p23-stat"><span>预计输出片段</span><b>${s.estimatedSegments}</b></div></div><div style="margin-top:8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap"><small>目标发布目录：<code>${escapeHtml(data.deliveryTargetPath||'')}</code></small><button class="btn" type="button" id="pfCopyDeliveryPath">复制发布路径</button></div>${blocks}${warns}`;
          document.getElementById('pfCopyDeliveryPath')?.addEventListener('click',()=>{navigator.clipboard?.writeText(data.deliveryTargetPath||'').then(()=>showToast('已复制目标发布目录')).catch(()=>showToast(data.deliveryTargetPath||''))});
        }catch(error){pfResult.textContent=error.message;showToast(error.message)}finally{pfBtn.disabled=false;pfBtn.textContent='预检所选批次'}
      };
    }
  }
  function episodeCountLabel(bundle){return `${Number(bundle.episodeCount||0)} 条 Episode / ${bundle.files.length} 个文件`}
  function legacyExportsTemplate(){
    const jobs=extRead('embodiedExports',[]),assets=getAssets(),accepted=new Set(packageHealthRows(qualityHealthSnapshot()).filter(item=>item.status==='已验收'&&item.ready).map(item=>item.id)),issues=extRead('embodiedIssues',[]),blocked=new Set(issues.filter(item=>item.status!=='已关闭').map(item=>item.assetId)),eligible=assets.filter(item=>item.bundleId&&accepted.has(item.bundleId)&&item.serverFile&&item.status==='已通过'&&!blocked.has(item.id));
    return m(`[div class="ext-grid"][section class="panel"][div class="panel-head"][div][div class="panel-title"]创建交付清单[/div][div class="panel-sub"]保留原始格式，记录文件哈希、质检证据和 Episode 标注[/div][/div][/div][div class="ext-form"][label for="exportName"]清单名称[/label][input class="input" style="width:100%" id="exportName" value="Embodied-Quality-Release" /][p]当前有 ${eligible.length} 个已验收批次资产满足交付条件[/p][div class="tag-cloud" style="padding:0"][button class="tag-option selected" data-export-content="原始文件"]原始文件引用[/button][button class="tag-option selected" data-export-content="质量报告"]质检证据[/button][button class="tag-option selected" data-export-content="标注清单"]标注 JSONL[/button][/div][div class="modal-foot" style="padding:16px 0 0"][button class="btn primary" id="createExport"][i data-lucide="package-plus"][/i]生成清单[/button][/div][/div][/section][section class="panel"][div class="panel-head"][div][div class="panel-title"]交付门禁[/div][div class="panel-sub"]须先完成原文件、质检、Episode 标注与批次验收[/div][/div][/div][div class="check-list"]${gateMarkup('已存原文件',assets.filter(item=>item.serverFile).length,assets.length,'hard-drive')}${gateMarkup('质检通过',assets.filter(item=>item.serverFile&&item.status==='已通过'&&!blocked.has(item.id)).length,assets.length,'shield-check')}${gateMarkup('可交付资产',eligible.length,assets.length,'package-check')}[/div][/section][/div][section class="panel" style="margin-top:17px"][div class="panel-head"][div][div class="panel-title"]交付记录[/div][div class="panel-sub"]清单只提供原始文件下载地址，不包含转换后的数据包[/div][/div][button class="btn" id="exportManifest"][i data-lucide="file-down"][/i]导出记录 CSV[/button][/div][div class="table-scroll"][table class="module-table"][thead][tr][th]编号[/th][th]清单名称[/th][th]格式[/th][th]资产数[/th][th]创建时间[/th][th]状态[/th][th]下载[/th][/tr][/thead][tbody]${jobs.length?jobs.map(exportRow).join(''):m('[tr][td colspan="7"][div class="empty-inline"]尚无交付清单[/div][/td][/tr]')}[/tbody][/table][/div][/section]`);
  }
  function gateMarkup(name,current,total,icon){const ok=total>0&&current===total;return m(`[div class="check-item"][div class="check-icon ${ok?'green':'red'}"][i data-lucide="${ok?'check':icon}"][/i][/div][div class="check-copy"][b]${name}[/b][small]${ok?'全部满足':'存在未满足门禁的项目'}[/small][/div][span class="check-value"]${current}/${total}[/span][/div]`)}
  function legacyExportRow(job){return `[tr][td]${escapeHtml(job.id)}[/td][td]${escapeHtml(job.name)}[/td][td]${escapeHtml(job.format)}[/td][td]${Number(job.assetCount||0)}[/td][td]${escapeHtml(job.createdAt?new Date(job.createdAt).toLocaleString('zh-CN',{hour12:false}):'--')}[/td][td]${statusBadge(job.status)}[/td][td][a class="btn" href="/api/exports/${encodeURIComponent(job.id)}/download" download]Manifest[/a] ${Number(job.annotationCount||0)?`[a class="btn" href="/api/exports/${encodeURIComponent(job.id)}/annotations" download]标注 JSONL[/a]`:''}[/td][/tr]`}
  function legacyBindExports(){
    const accepted=packageHealthRows(qualityHealthSnapshot()).some(item=>item.status==='已验收'&&item.ready);
    document.getElementById('createExport').disabled=!accepted;
    document.getElementById('createExport').title=accepted?'生成已验收批次的原始格式清单':'请先完成质检、标注和批次验收';
    let format='LeRobot';document.querySelectorAll('[data-format]').forEach(card=>card.onclick=()=>{document.querySelectorAll('[data-format]').forEach(x=>x.classList.remove('selected'));card.classList.add('selected');format=card.dataset.format});
    document.querySelectorAll('[data-export-content]').forEach(button=>button.onclick=()=>button.classList.toggle('selected'));
    document.getElementById('createExport').onclick=async()=>{const name=document.getElementById('exportName').value.trim(),button=document.getElementById('createExport'),contents=[...document.querySelectorAll('[data-export-content].selected')].map(item=>item.dataset.exportContent);if(!name){showToast('请输入交付包名称');return}if(!contents.length){showToast('至少选择一项包含内容');return}button.disabled=true;try{const response=await fetch('/api/exports',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,format,contents,user:'林晓雯'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'交付清单生成失败');extWrite('embodiedExports',data.exports||[]);moduleTemplates.exports=exportsTemplate();showPage('exports');showToast(`服务端 Manifest 已生成：${data.job.assetCount} 个资产`)}catch(error){showToast(error.message)}finally{button.disabled=false}};
    document.getElementById('exportManifest').onclick=()=>downloadCsv('export-jobs.csv',extRead('embodiedExports',[]));
  }
  function datasetsTemplate(){const datasets=extRead('embodiedDatasets',[]),assets=getAssets(),issues=extRead('embodiedIssues',[]),accepted=new Set(packageHealthRows(qualityHealthSnapshot()).filter(item=>item.status==='已验收'&&item.ready).map(item=>item.id)),openIds=new Set(issues.filter(item=>item.status!=='已关闭').map(item=>item.assetId)),eligible=assets.filter(item=>item.bundleId&&accepted.has(item.bundleId)&&item.serverFile&&item.status==='已通过'&&!openIds.has(item.id)),published=datasets.filter(item=>item.status==='已发布').length,frozen=datasets.filter(item=>item.status==='已冻结').length,uniqueAssets=new Set(datasets.flatMap(item=>(item.assets||[]).map(asset=>asset.id))).size;return m(`
    [div class="ext-kpis"][div class="ext-kpi"][span]数据集版本[/span][b]${datasets.length}[/b][small]服务端资产快照[/small][/div][div class="ext-kpi"][span]已冻结[/span][b]${frozen}[/b][small]保留文件哈希[/small][/div][div class="ext-kpi"][span]已发布[/span][b]${published}[/b][small]可供外部系统查询[/small][/div][div class="ext-kpi"][span]纳入资产[/span][b]${uniqueAssets}[/b][small]按资产编号去重[/small][/div][/div]
    [section class="panel"][div class="panel-head"][div][div class="panel-title"]冻结数据集版本[/div][div class="panel-sub"]仅快照原始文件、质量和标注门禁全部通过的资产，当前 ${eligible.length} 个[/div][/div][/div][div class="ext-form"][div class="form-row"][div][label]数据集名称[/label][input class="input" id="datasetName" style="width:100%" placeholder="例如：Teleop-Assembly" /][/div][div][label]版本号[/label][input class="input" id="datasetVersion" style="width:100%" placeholder="v1.0.0" /][/div][/div][div class="modal-foot" style="padding:14px 0 0"][button class="btn primary" id="datasetBuild"][i data-lucide="layers-3"][/i]冻结当前门禁资产[/button][/div][/div][/section]
    [section class="panel" style="margin-top:17px"][div class="panel-head"][div][div class="panel-title"]版本目录[/div][div class="panel-sub"]记录资产哈希、类型构成和快照校验和[/div][/div][/div][div class="table-scroll"][table class="module-table"][thead][tr][th]数据集 / 版本[/th][th]资产数[/th][th]类型构成[/th][th]校验和[/th][th]更新时间[/th][th]状态[/th][th]操作[/th][/tr][/thead][tbody data-server-managed="true" id="serverDatasetRows"]${datasets.length?datasets.map(datasetRow).join(''):m('[tr][td colspan="7"][div class="empty-inline"]尚未冻结数据集版本[/div][/td][/tr]')}[/tbody][/table][/div][/section]`)}
  function datasetRow(item){const composition=Object.entries(item.composition||{}).filter(([,count])=>count).map(([type,count])=>`${type} ${count}`).join(' · ')||'—',action=item.status==='已冻结'?`[button class="btn primary" data-dataset-status="已发布" data-dataset-id="${escapeHtml(item.id)}"]发布[/button]`:item.status==='已发布'?`[button class="btn" data-dataset-status="已归档" data-dataset-id="${escapeHtml(item.id)}"]归档[/button]`:'—';return m(`[tr][td][b]${escapeHtml(item.name)} ${escapeHtml(item.version)}[/b][br][small]${escapeHtml(item.id)}[/small][/td][td]${Number(item.assetCount||0)}[/td][td]${escapeHtml(composition)}[/td][td][code]${escapeHtml(String(item.checksum||'').slice(0,16))}[/code][/td][td]${escapeHtml(item.updatedAt?new Date(item.updatedAt).toLocaleString('zh-CN',{hour12:false}):'--')}[/td][td]${statusBadge(item.status)}[/td][td]${action}[/td][/tr]`)}
  function bindDatasets(){const build=document.getElementById('datasetBuild');build.disabled=!packageHealthRows(qualityHealthSnapshot()).some(item=>item.status==='已验收'&&item.ready);build.title=build.disabled?'请先完成质检、标注和批次验收':'冻结已验收批次资产';build.onclick=async()=>{const name=document.getElementById('datasetName').value.trim(),version=document.getElementById('datasetVersion').value.trim();if(!name||!version){showToast('请填写数据集名称和版本号');return}build.disabled=true;try{const response=await fetch('/api/datasets',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,version,user:'林晓雯'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'数据集冻结失败');extWrite('embodiedDatasets',data.datasets||[]);moduleTemplates.datasets=datasetsTemplate();showPage('datasets');showToast(`数据集 ${data.dataset.name} ${data.dataset.version} 已冻结`)}catch(error){showToast(error.message)}finally{build.disabled=false}};document.querySelectorAll('[data-dataset-status]').forEach(button=>button.onclick=async()=>{button.disabled=true;try{const response=await fetch('/api/datasets/status',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:button.dataset.datasetId,status:button.dataset.datasetStatus,user:'林晓雯'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'数据集状态更新失败');extWrite('embodiedDatasets',data.datasets||[]);moduleTemplates.datasets=datasetsTemplate();showPage('datasets');showToast(`数据集状态已更新为：${button.dataset.datasetStatus}`)}catch(error){button.disabled=false;showToast(error.message)}})}
  function trainingTemplate(){const jobs=extRead('embodiedTrainingJobs',[]),feedback=extRead('embodiedFeedbackSamples',[]),datasets=extRead('embodiedDatasets',[]).filter(item=>item.status==='已冻结'||item.status==='已发布'),running=jobs.filter(item=>item.status==='运行中').length,completed=jobs.filter(item=>item.status==='已完成').length,failed=jobs.filter(item=>item.status==='已失败').length,feedbackCount=feedback.reduce((sum,item)=>sum+Number(item.count||0),0),datasetOptions=datasets.length?datasets.map(item=>`[option value="${escapeHtml(item.id)}"]${escapeHtml(item.name)} ${escapeHtml(item.version)} · ${item.status}[/option]`).join(''):'[option value=""]暂无可训练数据集[/option]',jobOptions=jobs.length?jobs.map(item=>`[option value="${escapeHtml(item.id)}"]${escapeHtml(item.name)} · ${escapeHtml(item.status)}[/option]`).join(''):'[option value=""]暂无训练任务[/option]';return m(`
    [div class="ext-kpis"][div class="ext-kpi"][span]训练任务[/span][b]${jobs.length}[/b][small]仅记录调度与验收状态[/small][/div][div class="ext-kpi"][span]运行中[/span][b]${running}[/b][small]等待外部训练系统回报[/small][/div][div class="ext-kpi"][span]已完成[/span][b]${completed}[/b][small]保留数据集血缘[/small][/div][div class="ext-kpi"][span]回流样本[/span][b]${feedbackCount}[/b][small]${failed} 个失败任务[/small][/div][/div]
    [div class="ext-grid"][section class="panel"][div class="panel-head"][div][div class="panel-title"]创建训练任务[/div][div class="panel-sub"]绑定冻结数据集和算法，不模拟 GPU 执行[/div][/div][/div][div class="ext-form"][label]任务名称[/label][input class="input" id="trainingName" style="width:100%" placeholder="例如：遥操作业策略训练" /][div class="form-row"][div][label]数据集版本[/label][select class="select" id="trainingDataset" style="width:100%"]${datasetOptions}[/select][/div][div][label]算法[/label][select class="select" id="trainingAlgorithm" style="width:100%"][option]ACT[/option][option]Diffusion Policy[/option][option]SmolVLA[/option][option]GR00T N1[/option][/select][/div][/div][label]关联模型编号（可选）[/label][input class="input" id="trainingModel" style="width:100%" placeholder="例如：ACT-TELEOP-001" /][div class="modal-foot" style="padding:14px 0 0"][button class="btn primary" id="trainingCreate"][i data-lucide="play"][/i]创建调度记录[/button][/div][/div][/section]
    [section class="panel"][div class="panel-head"][div][div class="panel-title"]失败样本回流[/div][div class="panel-sub"]登记评测或线上运行中发现的失败样本[/div][/div][/div][div class="ext-form"][div class="form-row"][div][label]训练任务[/label][select class="select" id="feedbackTraining" style="width:100%"]${jobOptions}[/select][/div][div][label]数据类型[/label][select class="select" id="feedbackType" style="width:100%"]${DATA_TYPES.map(type=>`[option]${type}[/option]`).join('')}[/select][/div][/div][div class="form-row"][div][label]样本数[/label][input class="input" id="feedbackCount" type="number" min="1" value="1" style="width:100%" /][/div][div][label]场景[/label][input class="input" id="feedbackScene" style="width:100%" placeholder="例如：精密插接" /][/div][/div][label]失败原因[/label][input class="input" id="feedbackReason" style="width:100%" placeholder="例如：遮挡导致末端定位漂移" /][div class="modal-foot" style="padding:14px 0 0"][button class="btn" id="feedbackSave"][i data-lucide="rotate-ccw"][/i]登记回流[/button][/div][/div][/section][/div]
    [section class="panel" style="margin-top:17px"][div class="panel-head"][div][div class="panel-title"]训练调度记录[/div][div class="panel-sub"]状态由人工或外部训练系统确认[/div][/div][/div][div class="table-scroll"][table class="module-table"][thead][tr][th]任务 / 编号[/th][th]数据集</th][th]算法 / 模型[/th][th]进度[/th][th]成功率[/th][th]状态[/th][th]操作[/th][/tr][/thead][tbody data-server-managed="true" id="serverTrainingRows"]${jobs.length?jobs.map(trainingRow).join(''):m('[tr][td colspan="7"][div class="empty-inline"]尚未创建训练任务[/div][/td][/tr]')}[/tbody][/table][/div][/section]
    [section class="panel" style="margin-top:17px"][div class="panel-head"][div][div class="panel-title"]失败样本清单[/div][div class="panel-sub"]用于后续归因、补采和新版本数据集构建[/div][/div][/div][div class="table-scroll"][table class="module-table"][thead][tr][th]记录编号[/th][th]训练任务[/th][th]类型</th][th]场景[/th][th]样本数[/th][th]原因[/th][th]状态[/th][/tr][/thead][tbody]${feedback.length?feedback.map(item=>m(`[tr][td]${escapeHtml(item.id)}[/td][td]${escapeHtml(item.training)}[/td][td]${typeBadge(item.type)}[/td][td]${escapeHtml(item.scene)}[/td][td]${Number(item.count||0)}[/td][td]${escapeHtml(item.reason)}[/td][td]${statusBadge(item.status)}[/td][/tr]`)).join(''):m('[tr][td colspan="7"][div class="empty-inline"]尚未登记失败样本[/div][/td][/tr]')}[/tbody][/table][/div][/section]`)}
  function trainingRow(job){const actions=job.status==='排队中'?`[button class="btn primary" data-training-status="运行中" data-training-id="${escapeHtml(job.id)}"]启动[/button]`:job.status==='运行中'?`[button class="btn" data-training-status="已暂停" data-training-id="${escapeHtml(job.id)}"]暂停[/button][button class="btn success" data-training-status="已完成" data-training-id="${escapeHtml(job.id)}"]完成[/button]`:job.status==='已暂停'?`[button class="btn primary" data-training-status="运行中" data-training-id="${escapeHtml(job.id)}"]继续[/button]`:'—';return m(`[tr][td][b]${escapeHtml(job.name)}[/b][br][small]${escapeHtml(job.id)}[/small][/td][td]${escapeHtml(job.dataset)}[/td][td]${escapeHtml(job.algorithm)}[br][small]${escapeHtml(job.modelId||'未关联')}[/small][/td][td]${Number(job.progress||0)}%[/td][td]${job.successRate==null?'--':`${Number(job.successRate)}%`}[/td][td]${statusBadge(job.status)}[/td][td][div class="row-actions"]${actions}[/div][/td][/tr]`)}
  async function updateTrainingStatus(id,status,button){button.disabled=true;try{const response=await fetch('/api/training/status',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,status,user:'林晓雯'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'训练状态更新失败');extWrite('embodiedTrainingJobs',data.trainingJobs||[]);moduleTemplates.training=trainingTemplate();showPage('training');showToast(`训练任务已更新为：${status}`)}catch(error){button.disabled=false;showToast(error.message)}}
  function bindTraining(){const create=document.getElementById('trainingCreate');create.onclick=async()=>{const name=document.getElementById('trainingName').value.trim(),datasetId=document.getElementById('trainingDataset').value,algorithm=document.getElementById('trainingAlgorithm').value,modelId=document.getElementById('trainingModel').value.trim();if(!name||!datasetId){showToast('请填写任务名称并选择可训练数据集');return}create.disabled=true;try{const response=await fetch('/api/training',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,datasetId,algorithm,modelId,user:'林晓雯'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'训练任务创建失败');extWrite('embodiedTrainingJobs',data.trainingJobs||[]);moduleTemplates.training=trainingTemplate();showPage('training');showToast(`训练调度记录已创建：${data.job.id}`)}catch(error){showToast(error.message)}finally{create.disabled=false}};document.querySelectorAll('[data-training-status]').forEach(button=>button.onclick=()=>updateTrainingStatus(button.dataset.trainingId,button.dataset.trainingStatus,button));const save=document.getElementById('feedbackSave');save.onclick=async()=>{const trainingId=document.getElementById('feedbackTraining').value,count=Number(document.getElementById('feedbackCount').value),type=document.getElementById('feedbackType').value,scene=document.getElementById('feedbackScene').value.trim(),reason=document.getElementById('feedbackReason').value.trim();if(!trainingId||!count||!reason){showToast('请选择训练任务，并填写样本数和失败原因');return}save.disabled=true;try{const response=await fetch('/api/training/feedback',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({trainingId,count,type,scene,reason,user:'林晓雯'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'失败样本登记失败');extWrite('embodiedFeedbackSamples',data.feedbackSamples||[]);moduleTemplates.training=trainingTemplate();showPage('training');showToast(`已登记 ${data.record.count} 条失败样本`)}catch(error){showToast(error.message)}finally{save.disabled=false}}}
  function tasksTemplate(){
    const tasks=readStore(storageKey.tasks),running=tasks.filter(task=>task.status==='进行中').length,pending=tasks.filter(task=>task.status==='待验收').length,completed=tasks.filter(task=>task.status==='已完成').length,accepted=tasks.reduce((sum,task)=>sum+Number(task.metrics?.accepted||0),0);
    return m(`
      [div class="ext-kpis"]
        [div class="ext-kpi"][span]任务总数[/span][b]${tasks.length}[/b][small]服务端持久化任务[/small][/div]
        [div class="ext-kpi"][span]进行中[/span][b]${running}[/b][small]正在采集生产数据[/small][/div]
        [div class="ext-kpi"][span]待验收[/span][b]${pending}[/b][small]等待治理负责人签署[/small][/div]
        [div class="ext-kpi"][span]验收产出[/span][b]${accepted}[/b][small]${completed} 个任务已完成[/small][/div]
      [/div]
      [section class="panel"]
        [div class="panel-head"][div][div class="panel-title"]采集生产工单[/div][div class="panel-sub"]节点、资产、质检问题和验收签署形成可追溯闭环[/div][/div][button class="btn primary" id="taskCreateInline"][i data-lucide="plus"][/i]新建任务[/button][/div]
        [div class="table-scroll"][table class="module-table task-table"][thead][tr][th]任务 / 场景[/th][th]类型 / 节点[/th][th]负责人 / 截止[/th][th]产出进度[/th][th]验收门槛[/th][th]状态[/th][th]操作[/th][/tr][/thead][tbody id="taskRows"][/tbody][/table][/div]
      [/section]`);
  }
  function taskActions(task){const status=task.status||'待启动',metrics=task.metrics||{},actions=[];actions.push(`[button class="btn" data-task-detail="${escapeHtml(task.id)}"]详情[/button]`);if(status==='待启动')actions.push(`[button class="btn primary" data-task-status="进行中" data-task-id="${escapeHtml(task.id)}"]启动[/button]`);if(status==='进行中'){actions.push(`[button class="btn" data-task-status="已暂停" data-task-id="${escapeHtml(task.id)}"]暂停[/button]`);actions.push(`[button class="btn success" data-task-status="待验收" data-task-id="${escapeHtml(task.id)}"${metrics.acceptanceReady?'':' disabled title="尚未达到验收门槛"'}]提交验收[/button]`)}if(status==='已暂停')actions.push(`[button class="btn primary" data-task-status="进行中" data-task-id="${escapeHtml(task.id)}"]继续[/button]`);if(status==='待验收'&&authUser?.role==='数据治理负责人'){actions.push(`[button class="btn" data-task-status="进行中" data-task-id="${escapeHtml(task.id)}"]退回[/button]`);actions.push(`[button class="btn success" data-task-status="已完成" data-task-id="${escapeHtml(task.id)}"]验收通过[/button]`)}actions.push(`[button class="btn" data-task-report="${escapeHtml(task.id)}" title="下载验收报告"][i data-lucide="file-down"][/i][/button]`);return actions.join('')}
  async function openTaskDetail(taskId){
    const task=readStore(storageKey.tasks).find(item=>item.id===taskId);if(!task)return;
    const box=document.getElementById('modelPicker');if(!box)return;
    box.innerHTML=m(`[div class="search-box" style="width:min(920px,calc(100vw - 30px))"][div class="popover-head"][span]生产工单详情 · ${escapeHtml(task.name)}[/span][button class="close" id="taskDetailClose"][i data-lucide="x"][/i][/button][/div][div style="padding:17px;max-height:72vh;overflow:auto"][div class="ext-kpis" style="margin:0 0 16px"][div class="ext-kpi"][span]产出进度[/span][b]${Number(task.metrics?.assetCount||0)} / ${Number(task.metrics?.targetCount||task.targetCount||0)}[/b][small]${Number(task.metrics?.progress||0)}%[/small][/div][div class="ext-kpi"][span]原始文件[/span][b]${Number(task.metrics?.uploaded||0)}[/b][small]已上传到服务端[/small][/div][div class="ext-kpi"][span]验收通过[/span][b]${Number(task.metrics?.accepted||0)}[/b][small]最低 ${Number(task.metrics?.acceptanceScore||task.acceptanceScore||90)} 分[/small][/div][div class="ext-kpi"][span]未关闭问题[/span][b]${Number(task.metrics?.openIssues||0)}[/b][small]阻断验收[/small][/div][/div][div class="issue-evidence" style="margin-bottom:16px"][b]${escapeHtml(task.status||'待启动')} · ${escapeHtml(task.type)} · ${escapeHtml(task.scene||'未填写场景')}[/b][span]负责人：${escapeHtml(task.owner||'未分配')} · 截止：${escapeHtml(task.deadline||'未设置')} · 节点：${escapeHtml((task.nodeIds||[]).join('、')||'未绑定')}[/span][p]${escapeHtml(task.description||'未填写任务说明')}</p></div><div class="table-scroll" id="taskDetailTable"][div class="empty-inline" style="padding:28px"]正在读取关联资产…[/div][/div][/div][div class="modal-foot"][button class="btn" id="taskDetailReport"][i data-lucide="file-down"][/i]下载验收报告[/button][button class="btn primary" id="taskDetailCloseBottom"]关闭</button][/div][/div]`);box.classList.add('show');lucide.createIcons();const close=()=>box.classList.remove('show');document.getElementById('taskDetailClose').onclick=close;document.getElementById('taskDetailCloseBottom').onclick=close;document.getElementById('taskDetailReport').onclick=()=>{window.location.href=`/api/tasks/${encodeURIComponent(task.id)}/report`};
    try{const [assetResponse,issueResponse]=await Promise.all([fetch('/api/assets',{cache:'no-store'}),fetch('/api/issues',{cache:'no-store'})]),assetData=await assetResponse.json(),issueData=await issueResponse.json();if(!assetResponse.ok)throw new Error(assetData.error||'资产读取失败');const assets=(assetData.assets||[]).filter(asset=>asset.taskId===task.id),issues=issueResponse.ok?(issueData.issues||[]):[],issueCount=asset=>issues.filter(issue=>issue.assetId===asset.id&&issue.status!=='已关闭').length,table=document.getElementById('taskDetailTable');table.innerHTML=assets.length?m(`[table class="module-table ext-table"][thead][tr][th]资产[/th][th]类型[/th][th]原始文件[/th][th]质量分[/th][th]问题[/th][th]状态[/th][/tr][/thead][tbody]${assets.map(asset=>`[tr][td][b]${escapeHtml(asset.name)}[/b][br][small]${escapeHtml(asset.id)}[/small][/td][td]${typeBadge(asset.type)}[/td][td]${asset.serverFile?'已存入服务端':'未上传'}[/td][td]${asset.score?Number(asset.score).toFixed(1):'--'}[/td][td]${issueCount(asset)}[/td][td]${statusBadge(asset.status||'待质检')}[/td][/tr>`).join('')}[/tbody][/table]`):m('[div class="empty-inline" style="padding:28px"]当前任务尚未关联资产，请在导入数据时选择该任务[/div]');lucide.createIcons()}catch(error){document.getElementById('taskDetailTable').innerHTML=m(`[div class="empty-inline" style="padding:28px"]无法读取关联资产：${escapeHtml(error.message)}[/div]`)}
  }
  function renderTaskRows(){
    const body=document.getElementById('taskRows');if(!body)return;const tasks=readStore(storageKey.tasks);
    body.innerHTML=tasks.length?tasks.map(task=>{const status=task.status||'待启动',metrics=task.metrics||{},progress=Number(metrics.progress||0),nodes=(task.nodeIds||[]).join('、')||'未绑定';return m(`[tr][td][b]${escapeHtml(task.name)}[/b][br][small]${escapeHtml(task.id)} · ${escapeHtml(task.scene||'未填写场景')}[/small][/td][td]${typeBadge(task.type)}[br][small]${escapeHtml(nodes)}[/small][/td][td]${escapeHtml(task.owner||'未分配')}[br][small]${escapeHtml(task.deadline||'未设置截止日期')}[/small][/td][td][b]${Number(metrics.assetCount||0)} / ${Number(metrics.targetCount||task.targetCount||0)}</b][div class="mini-progress task-progress"][i style="width:${progress}%"][/i][/div][small]原文件 ${Number(metrics.uploaded||0)}</small][/td][td][b]通过 ${Number(metrics.accepted||0)}</b][br][small]≥ ${Number(metrics.acceptanceScore||task.acceptanceScore||90)} 分 · 阻断 ${Number(metrics.openIssues||0)}</small][/td][td]${statusBadge(status)}[/td][td][div class="row-actions"]${taskActions(task)}[/div][/td][/tr]`)}).join(''):m('[tr][td colspan="7"][div class="empty-inline"]尚未创建采集任务[/div][/td][/tr]');
    body.querySelectorAll('[data-task-status]').forEach(button=>button.onclick=async()=>{button.disabled=true;try{const response=await fetch('/api/tasks/status',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:button.dataset.taskId,status:button.dataset.taskStatus,user:'林晓雯'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'任务状态更新失败');writeStore(storageKey.tasks,data.tasks);moduleTemplates.tasks=tasksTemplate();showPage('tasks');showToast(`任务状态已更新为：${button.dataset.taskStatus}`)}catch(error){button.disabled=false;showToast(error.message)}});
    body.querySelectorAll('[data-task-detail]').forEach(button=>button.onclick=event=>{event.stopPropagation();openTaskDetail(button.dataset.taskDetail)});
    body.querySelectorAll('[data-task-report]').forEach(button=>button.onclick=()=>{window.location.href=`/api/tasks/${encodeURIComponent(button.dataset.taskReport)}/report`});
  }
  function populateTaskForm(){const type=document.getElementById('taskType')?.value||'UMI',select=document.getElementById('taskNode');if(!select)return;const nodes=extRead('embodiedNodes',[]).filter(node=>node.type===type);select.innerHTML=`<option value="">暂不绑定节点</option>`+nodes.map(node=>`<option value="${escapeHtml(node.id)}">${escapeHtml(node.id)} · ${escapeHtml(node.site)} · ${escapeHtml(node.status)}</option>`).join('');const owner=document.getElementById('taskOwner');if(owner&&!owner.value)owner.value=authUser?.name||''}
  function bindTasksPage(){renderTaskRows();document.getElementById('taskCreateInline').onclick=()=>{populateTaskForm();document.getElementById('createBtn').click()};lucide.createIcons()}
  function nodesTemplate(){const nodes=extRead('embodiedNodes',[]),onlineNodes=nodes.filter(node=>node.status==='在线'),online=onlineNodes.length,latencies=onlineNodes.map(node=>Number(node.latency)).filter(Number.isFinite),average=latencies.length?Math.round(latencies.reduce((sum,value)=>sum+value,0)/latencies.length):null,highDisk=nodes.filter(node=>Number(node.disk)>=85).length,queued=nodes.reduce((sum,node)=>sum+Number(node.queue||0),0);return m(`
    [div class="ext-kpis"][div class="ext-kpi"][span]在线节点[/span][b]${online} / ${nodes.length}[/b][small]5 分钟心跳窗口[/small][/div][div class="ext-kpi"][span]平均上行延迟[/span][b]${average==null?'--':average+' ms'}[/b][small]仅统计在线节点[/small][/div][div class="ext-kpi"][span]上传队列[/span][b]${queued}[/b][small]节点待上传对象数[/small][/div][div class="ext-kpi"][span]磁盘预警[/span][b]${highDisk}[/b][small]使用率达到 85%</small][/div][/div]
    [section class="panel"][div class="panel-head"][div][div class="panel-title"]登记采集节点[/div][div class="panel-sub"]节点上线状态只接受服务端心跳，不使用固定演示数据[/div][/div][/div][div class="ext-form"][div class="form-row"][div][label]节点编号[/label][input class="input" id="nodeId" style="width:100%" placeholder="例如：TELEOP-01" /][/div][div][label]数据类型[/label][select class="select" id="nodeType" style="width:100%"]${DATA_TYPES.map(type=>`[option]${type}[/option]`).join('')}[/select][/div][/div][div class="form-row"][div][label]部署位置[/label][input class="input" id="nodeSite" style="width:100%" placeholder="例如：上海实验室" /][/div][div][label]Agent 版本[/label][input class="input" id="nodeVersion" style="width:100%" placeholder="例如：2.4.0" /][/div][/div][label]本地容量（GB）[/label][input class="input" id="nodeCapacity" type="number" min="0" value="0" style="width:100%" /][div class="modal-foot" style="padding:14px 0 0"][button class="btn primary" id="nodeRegister"][i data-lucide="server-cog"][/i]登记节点[/button][/div][/div][/section]
    [section class="panel" style="margin-top:17px"][div class="panel-head"][div][div class="panel-title"]节点运行状态[/div][div class="panel-sub"]最后心跳、延迟、磁盘和上传队列均来自服务端[/div][/div][button class="btn" id="diagnoseNodes"][i data-lucide="stethoscope"][/i]运行诊断[/button][/div][div class="node-grid"]${nodes.length?nodes.map(nodeCard).join(''):m('[div class="empty-inline" style="grid-column:1/-1;padding:48px"]尚未登记采集节点[/div]')}[/div][div class="ops-note" id="nodeDiagnosis"]等待运行诊断[/div][/section]
    [section class="p23-card" id="robotRoutesPanel"][div class="p23-head"][div][h3]机台 SN 与采集目录路由锁定[/h3][small]绑定后锁定 SN 与 NAS/本地目录路由，防止录采中途改名导致队列和归属漂移；支持轮换配对令牌[/small][/div][/div][div class="p23-row-form"][div class="field"][label]机台 SN[/label][input class="input" id="rbtRouteSn" placeholder="例如：MARVIN-HZ-01" /][/div][div class="field"][label]基地/城市[/label][input class="input" id="rbtRouteCity" placeholder="例如：湖州基地" /][/div][div class="field"][label]机型[/label][select class="select" id="rbtRouteModel"][option value="marvin"]marvin (16轴)[/option][option value="rm75"]rm75 (16轴)[/option][option value="r1pro"]r1pro (20轴)[/option][option value="acone"]acone (14轴)[/option][option value="telebotw"]telebotw (22轴)[/option][option value="so101"]so101 (6轴)[/option][/select][/div][div class="field"][label]原始采集目录路由[/label][input class="input" id="rbtRouteDir" placeholder="例如：Z:\\embodied\\marvin_01" /][/div][button class="btn primary" id="rbtRouteSave" type="button"]登记并绑定路由[/button][/div][div class="table-scroll"][table class="module-table"][thead][tr][th]机台 SN / 基地[/th][th]机型[/th][th]采集目录路由[/th][th]令牌前缀[/th][th]锁定状态[/th][th]操作[/th][/tr][/thead][tbody id="robotRoutesBody"][tr][td colspan="6"][div class="empty-inline"]正在加载机台路由…[/div][/td][/tr][/tbody][/table][/div][/section]`)}
  function nodeCard(node){const heartbeat=node.lastHeartbeat?new Date(node.lastHeartbeat).toLocaleString('zh-CN',{hour12:false}):'从未上报';return m(`[article class="node-card"][div class="node-head"][div class="node-name"][i class="node-dot ${node.status==='在线'?'':'offline'}"][/i]${escapeHtml(node.id)}[/div]${typeBadge(node.type)}[/div][div class="node-meta"][span]延迟[b]${node.latency==null?'--':Number(node.latency)+' ms'}[/b][/span][span]磁盘[b]${node.disk==null?'--':Number(node.disk)+'%'}[/b][/span][span]队列[b]${Number(node.queue||0)}[/b][/span][/div][div class="node-foot"][span]${escapeHtml(node.site)} · Agent ${escapeHtml(node.agentVersion||'未上报')}[/span][span style="color:${node.status==='在线'?'var(--green)':'var(--red)'}"]${node.status} · ${heartbeat}[/span][/div][div class="node-actions"][button class="btn" data-node-token="${escapeHtml(node.id)}" title="轮换节点接入令牌"][i data-lucide="key-round"][/i]轮换凭证[/button][/div][/article]`)}
  function showNodeCredential(nodeId,token){document.getElementById('nodeCredentialTitle').textContent=`${nodeId} 接入凭证`;document.getElementById('nodeCredentialValue').textContent=token;document.getElementById('nodeCredentialDialog').classList.add('show');lucide.createIcons()}
  function bindNodes(){const register=document.getElementById('nodeRegister');register.onclick=async()=>{const id=document.getElementById('nodeId').value.trim(),type=document.getElementById('nodeType').value,site=document.getElementById('nodeSite').value.trim(),agentVersion=document.getElementById('nodeVersion').value.trim(),capacityGb=Number(document.getElementById('nodeCapacity').value);if(!id||!site){showToast('请填写节点编号和部署位置');return}register.disabled=true;try{const response=await fetch('/api/nodes',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,type,site,agentVersion,capacityGb,user:'林晓雯'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'节点登记失败');extWrite('embodiedNodes',data.nodes||[]);moduleTemplates.nodes=nodesTemplate();showPage('nodes');refreshNotifications();if(data.agentToken)showNodeCredential(data.node.id,data.agentToken);else showToast(`节点 ${data.node.id} 已更新`)}catch(error){showToast(error.message)}finally{register.disabled=false}};document.getElementById('diagnoseNodes').onclick=async()=>{const button=document.getElementById('diagnoseNodes');button.disabled=true;try{const response=await fetch('/api/nodes/diagnose',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({user:'林晓雯'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'节点诊断失败');extWrite('embodiedNodes',data.nodes||[]);document.getElementById('nodeDiagnosis').textContent=data.warnings.length?data.warnings.join('；'):`${data.nodes.length} 个节点未发现预警`;showToast(data.warnings.length?`发现 ${data.warnings.length} 条节点预警`:'节点诊断完成')}catch(error){showToast(error.message)}finally{button.disabled=false}};document.querySelectorAll('[data-node-token]').forEach(button=>button.onclick=async()=>{if(!confirm(`轮换 ${button.dataset.nodeToken} 的接入凭证？旧凭证会立即失效。`))return;button.disabled=true;try{const response=await fetch('/api/nodes/token',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:button.dataset.nodeToken})}),data=await response.json();if(!response.ok)throw new Error(data.error||'凭证轮换失败');showNodeCredential(data.node.id,data.agentToken)}catch(error){showToast(error.message)}finally{button.disabled=false}});
    const loadRobotRoutes=async()=>{
      const tbody=document.getElementById('robotRoutesBody');if(!tbody)return;
      try{
        const resp=await rawFetch('/api/robots/routes',{cache:'no-store'}),data=await resp.json();
        const routes=data?.routes||[];
        tbody.innerHTML=routes.length?routes.map(r=>`<tr><td><b>${escapeHtml(r.sn)}</b><br><small>${escapeHtml(r.city||'')}</small></td><td>${escapeHtml(r.model||'')}</td><td><code>${escapeHtml(r.sourceDirectoryRoute||r.lerobotRoute||'')}</code></td><td><code>${escapeHtml(r.tokenPrefix||'--')}</code></td><td><span class="tier-pill ${r.locked?'tier-a':'tier-none'}">${r.locked?'已锁定防漂移':'未锁定'}</span></td><td><button class="btn" type="button" data-rbt-lock="${escapeHtml(r.id)}" data-next-lock="${r.locked?'0':'1'}">${r.locked?'解锁':'锁定路由'}</button> <button class="btn" type="button" data-rbt-rotate="${escapeHtml(r.id)}">轮换令牌</button></td></tr>`).join(''):'<tr><td colspan="6"><div class="empty-inline">尚未登记机台 SN 路由</div></td></tr>';
        tbody.querySelectorAll('[data-rbt-lock]').forEach(btn=>btn.onclick=async()=>{
          btn.disabled=true;
          try{const r=await rawFetch(`/api/robots/routes/${encodeURIComponent(btn.dataset.rbtLock)}/lock`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({locked:btn.dataset.nextLock==='1'})}),d=await r.json();if(!r.ok)throw new Error(d.error||'操作失败');showToast(d.route.locked?'机台路由已锁定':'机台路由已解锁');loadRobotRoutes()}catch(e){showToast(e.message)}finally{btn.disabled=false}
        });
        tbody.querySelectorAll('[data-rbt-rotate]').forEach(btn=>btn.onclick=async()=>{
          btn.disabled=true;
          try{const r=await rawFetch(`/api/robots/routes/${encodeURIComponent(btn.dataset.rbtRotate)}/rotate-token`,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}),d=await r.json();if(!r.ok)throw new Error(d.error||'轮换失败');showNodeCredential(d.route.sn,d.token);loadRobotRoutes()}catch(e){showToast(e.message)}finally{btn.disabled=false}
        });
      }catch(error){tbody.innerHTML=`<tr><td colspan="6">${escapeHtml(error.message)}</td></tr>`}
    };
    document.getElementById('rbtRouteSave')?.addEventListener('click',async event=>{
      const btn=event.currentTarget,sn=document.getElementById('rbtRouteSn')?.value.trim(),dir=document.getElementById('rbtRouteDir')?.value.trim();
      if(!sn||!dir){showToast('请填写机台 SN 和采集目录路由');return}
      btn.disabled=true;
      try{
        const resp=await rawFetch('/api/robots/routes',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sn,city:document.getElementById('rbtRouteCity')?.value.trim()||'默认基地',model:document.getElementById('rbtRouteModel')?.value||'marvin',sourceDirectoryRoute:dir,lockImmediately:true})}),data=await resp.json();
        if(!resp.ok||data.ok!==true)throw new Error(data.error||'登记失败');
        if(data.token)showNodeCredential(data.route.sn,data.token);
        showToast(`机台 ${data.route.sn} 路由已登记并锁定`);loadRobotRoutes();
      }catch(error){showToast(error.message)}finally{btn.disabled=false}
    });
    loadRobotRoutes();
  }
  function usersTemplate(){const members=extRead('embodiedMembers',[]),policies=extRead('embodiedRolePolicies',{}),active=members.filter(item=>item.status==='正常').length,pending=members.filter(item=>item.status==='待激活').length,disabled=members.filter(item=>item.status==='已停用').length,authMode=extRead('embodiedAuthMode','disabled');return m(`
    [div class="ext-kpis"][div class="ext-kpi"][span]成员账号[/span][b]${members.length}[/b][small]服务端持久化记录[/small][/div][div class="ext-kpi"][span]正常账号[/span][b]${active}[/b][small]可通过登录验证[/small][/div][div class="ext-kpi"][span]待激活[/span][b]${pending}[/b][small]暂不可登录[/small][/div][div class="ext-kpi"][span]身份认证[/span][b]${authMode==='local'?'已启用':'未启用'}[/b][small]本地账号与签名会话[/small][/div][/div]
    [div class="ext-grid"][section class="panel"][div class="panel-head"][div][div class="panel-title"]创建成员账号[/div][div class="panel-sub"]由管理员设置初始密码，建议通过安全渠道单独告知成员[/div][/div][/div][div class="ext-form"][div class="form-row"][div][label]姓名[/label][input class="input" id="memberName" style="width:100%" placeholder="成员姓名" /][/div][div][label]工作邮箱[/label][input class="input" id="memberEmail" type="email" style="width:100%" placeholder="name@company.com" /][/div][/div][div class="form-row"][div][label]平台角色[/label][select class="select" id="memberRole" style="width:100%"]${ROLE_NAMES.map(role=>`[option]${role}[/option]`).join('')}[/select][/div][div][label]数据域[/label][select class="select" id="memberDomain" style="width:100%"]${['全部数据域',...DATA_TYPES].map(domain=>`[option]${domain}[/option]`).join('')}[/select][/div][/div][label]初始密码[/label][input class="input" id="memberPassword" type="password" autocomplete="new-password" style="width:100%" placeholder="至少 10 位，包含字母和数字" /][div class="modal-foot" style="padding:14px 0 0"][button class="btn primary" id="memberRegister"][i data-lucide="user-plus"][/i]创建账号[/button][/div][/div][/section]
    [section class="panel"][div class="panel-head"][div][div class="panel-title"]角色权限矩阵[/div][div class="panel-sub"]所有受保护写操作均由服务端按当前登录角色强制校验[/div][/div][/div][div class="annotation-list"]${ROLE_NAMES.map(role=>m(`[div class="annotation-card"][div][b]${role}[/b][p]${escapeHtml((policies[role]||[]).join(' · ')||'策略同步中')}</p>[/div][span class="status medium"]${(policies[role]||[]).length} 项[/span][/div]`)).join('')}[/div][/section][/div]
    [section class="panel" style="margin-top:17px"][div class="panel-head"][div][div class="panel-title"]成员与数据域[/div][div class="panel-sub"]账号状态与角色变更全部写入审计日志[/div][/div][/div][div class="table-scroll"][table class="module-table"][thead][tr][th]成员[/th][th]邮箱[/th][th]角色[/th][th]数据域[/th][th]最后登录[/th][th]权限数[/th][th]状态[/th][th]操作[/th][/tr][/thead][tbody data-server-managed="true" id="serverMemberRows"]${members.length?members.map(memberRow).join(''):m('[tr][td colspan="8"][div class="empty-inline"]尚未登记平台成员[/div][/td][/tr]')}[/tbody][/table][/div][/section]`)}
  function memberRow(member){const next=member.status==='正常'?'已停用':'正常',label=member.status==='正常'?'停用账号':'启用账号',lastLogin=member.lastLoginAt?new Date(member.lastLoginAt).toLocaleString('zh-CN',{hour12:false}):'从未登录';return m(`[tr][td][b]${escapeHtml(member.name)}[/b][br][small]${escapeHtml(member.id)}[/small][/td][td]${escapeHtml(member.email)}[/td][td]${escapeHtml(member.role)}[/td][td]${escapeHtml(member.domain)}[/td][td]${escapeHtml(lastLogin)}[/td][td]${(member.permissions||[]).length}[/td][td]${statusBadge(member.status)}[/td][td][button class="btn ${next==='正常'?'primary':''}" data-member-status="${next}" data-member-id="${escapeHtml(member.id)}"]${label}[/button][/td][/tr]`)}
  function bindUsers(){const register=document.getElementById('memberRegister');register.onclick=async()=>{const name=document.getElementById('memberName').value.trim(),email=document.getElementById('memberEmail').value.trim(),password=document.getElementById('memberPassword').value,role=document.getElementById('memberRole').value,domain=document.getElementById('memberDomain').value;if(!name||!email||!password){showToast('请填写姓名、有效邮箱和初始密码');return}register.disabled=true;try{const response=await fetch('/api/members',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,email,password,role,domain})}),data=await response.json();if(!response.ok)throw new Error(data.error||'成员账号创建失败');extWrite('embodiedMembers',data.members||[]);extWrite('embodiedRolePolicies',data.rolePolicies||{});extWrite('embodiedAuthMode',data.authMode||'local');moduleTemplates.users=usersTemplate();showPage('users');showToast(`成员账号 ${data.member.name} 已创建`)}catch(error){showToast(error.message)}finally{register.disabled=false}};document.querySelectorAll('[data-member-status]').forEach(button=>button.onclick=async()=>{button.disabled=true;try{const response=await fetch('/api/members/status',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:button.dataset.memberId,status:button.dataset.memberStatus})}),data=await response.json();if(!response.ok)throw new Error(data.error||'成员状态更新失败');extWrite('embodiedMembers',data.members||[]);moduleTemplates.users=usersTemplate();showPage('users');showToast(`成员账号状态已更新为：${button.dataset.memberStatus}`)}catch(error){button.disabled=false;showToast(error.message)}})}
  function auditTemplate(){const logs=extRead('embodiedAudit'),today=new Date().toLocaleDateString('zh-CN'),todayLogs=logs.filter(log=>String(log.time||'').startsWith(today)),automatic=todayLogs.filter(log=>['系统','系统质检引擎','节点代理'].includes(log.user)).length,changes=logs.filter(log=>/创建|更新|登记|上传|接收|冻结|发布|审核/.test(log.action)).length,governance=logs.filter(log=>/成员|权限|节点/.test(log.action)).length;return m(`
    [div class="ext-kpis"][div class="ext-kpi"][span]今日操作[/span][b]${todayLogs.length}[/b][small]自动事件 ${automatic} 条[/small][/div][div class="ext-kpi"][span]数据变更[/span][b]${changes}[/b][small]当前日志窗口统计[/small][/div][div class="ext-kpi"][span]治理事件[/span][b]${governance}[/b][small]成员、权限与节点[/small][/div][div class="ext-kpi"][span]日志保留[/span][b]${logs.length} / 1000[/b][small]服务端滚动窗口[/small][/div][/div]
    [section class="panel"][div class="panel-head"][div][div class="panel-title"]操作审计日志[/div][div class="panel-sub"]记录数据全生命周期关键动作[/div][/div][button class="btn" id="auditExport"][i data-lucide="download"][/i]导出日志[/button][/div][div class="ext-toolbar"][div class="search"][i data-lucide="search"][/i][input id="auditSearch" placeholder="搜索操作者、动作或对象" /][/div][select class="filter-select" id="auditAction"][option value="all"]全部动作[/option][option]审核[/option][option]质检[/option][option]导出[/option][option]节点[/option][/select][/div][div class="table-scroll"][table class="module-table"][thead][tr][th]时间[/th][th]操作者[/th][th]动作[/th][th]对象[/th][th]详情[/th][/tr][/thead][tbody id="auditRows"]${logs.map(auditRow).join('')}[/tbody][/table][/div][/section]`)}
  function auditRow(log){return `[tr][td]${log.time}[/td][td]${log.user}[/td][td class="audit-action"]${escapeHtml(log.action)}[/td][td]${escapeHtml(log.target)}[/td][td class="audit-detail"]${escapeHtml(log.detail)}[/td][/tr]`}
  function bindAudit(){const filter=()=>{const query=document.getElementById('auditSearch').value.toLowerCase(),action=document.getElementById('auditAction').value;document.querySelectorAll('#auditRows tr').forEach(row=>row.style.display=row.textContent.toLowerCase().includes(query)&&(action==='all'||row.textContent.includes(action))?'':'none')};document.getElementById('auditSearch').oninput=filter;document.getElementById('auditAction').onchange=filter;document.getElementById('auditExport').onclick=()=>downloadCsv('audit-log.csv',extRead('embodiedAudit'))}
  function runsTemplate(){const runs=extRead('embodiedRuns',[]),completed=runs.filter(run=>run.status==='已完成').length,failed=runs.filter(run=>run.status==='失败'||run.status==='部分完成').length,last=runs[0];return m(`
    [div class="ext-kpis"][div class="ext-kpi"][span]运行总数[/span][b]${runs.length}[/b][small]保留最近 100 次[/small][/div][div class="ext-kpi"][span]已完成[/span][b]${completed}[/b][small]具备可复核快照[/small][/div][div class="ext-kpi"][span]异常运行[/span][b class="${failed?'danger':''}">${failed}[/b][small]需要查看节点证据[/small][/div][div class="ext-kpi"][span]最近耗时[/span][b]${last?`${last.duration} 秒`:'--'}[/b][small]${last?escapeHtml(last.kind||'质检'):'尚未执行'}[/small][/div][/div]
    [section class="panel"][div class="panel-head"][div][div class="panel-title"]运行记录</div][div class="panel-sub"]每次显式执行独立留痕，记录节点状态、耗时、批次范围和证据摘要，不覆盖历史结果。</div>[/div]
      [div class="table-scroll"][table class="module-table ext-table"][thead][tr][th]运行编号[/th][th]类型 / 范围[/th][th]状态[/th][th]节点进度[/th][th]对象数[/th][th]耗时[/th][th]开始时间[/th][th]操作[/th][/tr][/thead][tbody]${runs.length?runs.map(run=>`[tr][td][b]${escapeHtml(run.id)}[/b][br][small]${escapeHtml(run.batchId||'未关联批次')}[/small][/td][td]${escapeHtml(run.kind||'质检')}[br][small]${escapeHtml(run.scope||'')}[/small][/td][td]${statusBadge(run.status||'已完成')}[/td][td]${(run.nodes||[]).filter(node=>node.status==='已完成').length} / ${(run.nodes||[]).length}[/td][td]${run.summary?.total??run.targetIds?.length??0}[/td][td]${run.duration??'--'} 秒[/td][td]${escapeHtml(run.startedAt?new Date(run.startedAt).toLocaleString('zh-CN',{hour12:false}):'--')}[/td][td][button class="btn" data-run-detail="${escapeHtml(run.id)}"]查看详情[/button][/td][/tr]`).join(''):m('[tr][td colspan="8"][div class="empty-inline"]尚无运行记录。执行一次质量检测后，这里会显示完整的节点快照。[/div][/td][/tr]')}[/tbody][/table][/div]
    [/section]`) }
  function bindRuns(){document.querySelectorAll('[data-run-detail]').forEach(button=>button.onclick=()=>openRunDetail(button.dataset.runDetail))}
  function openRunDetail(id){const run=extRead('embodiedRuns',[]).find(item=>item.id===id);if(!run)return;const box=document.getElementById('runDetail');box.innerHTML=m(`[div class="search-box" style="width:min(760px,calc(100vw - 30px))"][div class="popover-head"][span]运行详情 · ${escapeHtml(run.id)}[/span][button class="close" id="runDetailClose"][i data-lucide="x"][/i][/button][/div][div style="padding:17px;max-height:74vh;overflow:auto"][div class="detail-grid"][div class="detail-card"][span]类型[/span][b]${escapeHtml(run.kind||'质检')}[/b][/div][div class="detail-card"][span]批次 / 范围[/span][b]${escapeHtml(run.batchId||'--')} · ${escapeHtml(run.scope||'--')}[/b][/div][div class="detail-card"][span]耗时[/span][b]${run.duration??'--'} 秒[/b][/div][div class="detail-card"][span]对象 / 问题[/span][b]${run.summary?.total??0} / ${run.summary?.issueCount??0}[/b][/div][/div][h3 class="section-title"]节点执行轨迹[/h3][div class="run-node-list"]${(run.nodes||[]).map(node=>`[div class="run-node"][span class="run-node-dot ${node.status==='已完成'?'ok':'bad'}"][/span][div][b]${escapeHtml(node.label||node.id)}[/b][small]${escapeHtml(node.status||'未知')} · ${escapeHtml(node.detail||'')}[/small][/div][/div]`).join('')||m('[div class="empty-inline"]没有节点明细[/div]')}[/div][h3 class="section-title"]证据摘要[/h3][div class="run-evidence-list"]${(run.evidence||[]).slice(0,30).map(item=>`[div][b]${escapeHtml(item.name||item.assetId)}[/b][small]质量分 ${item.score??'--'} · ${escapeHtml((item.issues||[]).join('、')||'未发现问题')}[/small][/div]`).join('')||m('[div class="empty-inline"]没有证据摘要[/div]')}[/div][/div][/div]`);box.classList.add('show');document.getElementById('runDetailClose').onclick=()=>box.classList.remove('show');lucide.createIcons()}
  function assetsTemplate(){return m(`
    [div class="ext-kpis"]
      [div class="ext-kpi"][span]UMI 数据资产[/span][b id="assetKpiUmi"]0[/b][small]按资产条数统计[/small][/div]
      [div class="ext-kpi"][span]EGO 数据资产[/span][b id="assetKpiEgo"]0[/b][small]按资产条数统计[/small][/div]
      [div class="ext-kpi"][span]遥操数据资产[/span][b id="assetKpiTele"]0[/b][small]按资产条数统计[/small][/div]
      [div class="ext-kpi"][span]待质检资产[/span][b id="assetKpiPending"]0[/b][small]尚未执行质量检测[/small][/div]
    [/div]
    [div class="ops-note" id="assetPaginationNotice" style="margin:12px 0">资产分页状态加载中</div>
    [section class="panel"]
      [div class="panel-head"][div][div class="panel-title"]数据资产目录[/div][div class="panel-sub"]导入时选择数据类型、采集场景与关联模型，导入后可直接质检[/div][/div]
        [button class="btn" id="assetQcPending"][i data-lucide="play-circle"][/i]质检待检数据[/button]
        [button class="btn primary" id="assetImportBtn"][i data-lucide="folder-up"][/i]导入总文件夹[/button]
      [/div]
      [div class="ext-toolbar"]
        [div class="search"][i data-lucide="search"][/i][input id="assetSearch" placeholder="搜索资产名称、场景或关联模型" /][/div]
        [select class="filter-select" id="assetTypeFilter"][option value="all"]全部类型[/option][option]UMI[/option][option]EGO[/option][option]遥操[/option][/select]
        [select class="filter-select" id="assetStatusFilter"][option value="all"]全部质量状态[/option][option]已通过[/option][option]待深检[/option][option]待补传[/option][option]问题[/option][option]待质检[/option][/select]
        [select class="filter-select" id="assetModelFilter"][option value="all"]全部模型[/option][/select]
        [select class="filter-select" id="assetBundleFilter"][option value="all"]全部数据包[/option][/select]
        [select class="filter-select" id="assetFolderFilter"][option value="all"]全部文件夹[/option][/select]
        [span class="spacer"][/span][button class="btn filter-clear" id="assetClearFilters" type="button" hidden][i data-lucide="filter-x"][/i]清除筛选 [span class="count"]0[/span][/button][button class="btn" id="assetExportBtn"][i data-lucide="download"][/i]导出资产清单[/button]
      [/div]
      [div class="table-scroll"][table class="module-table ext-table"][thead][tr][th]资产名称[/th][th]类型[/th][th]场景 / 生产任务[/th][th]规模[/th][th]质量评分[/th][th]关联模型[/th][th]质检状态[/th][th]操作[/th][/tr][/thead][tbody id="assetRows"][/tbody][/table][/div]
    [/section]`)}
  function assetRow(asset){
    const score=asset.score?`[span class="quality-score ${scoreClass(asset.score)}"]${asset.score.toFixed(1)}[/span]`:'[span class="quality-score" style="color:#96a2b6"]--[/span]';
    const model=asset.model&&asset.model!=='未关联'?`[span class="model-chip"]${escapeHtml(asset.model)}[/span]`:'[span class="model-chip empty"]未关联[/span]';
    const bundle=asset.bundleId?`${asset.bundleName||asset.bundleId} · ${asset.bundleRoleLabel||asset.bundleRole||'数据包文件'}`:'';
    return m(`[tr class="module-row ext-asset-row" data-name="${escapeHtml(asset.name)}" data-type="${escapeHtml(asset.type)}" data-id="${escapeHtml(asset.id)}"][td][b]${escapeHtml(asset.name)}[/b][br][small style="color:#96a2b6"]${escapeHtml(asset.format)} · ${escapeHtml(asset.createdAt)}[/small][/td][td]${typeBadge(asset.type)}[/td][td]${escapeHtml(asset.scene)}[br][small]${escapeHtml(asset.taskName||asset.taskId||'未关联生产任务')}[/small]${bundle?`[br][small style="color:#78b9df"]数据包：${escapeHtml(bundle)}[/small]`:''}[/td][td]${scaleText(asset.records)}[/td][td]${score}[/td][td]${model}[/td][td]${statusBadge(asset.status)}[/td][td][div class="row-actions"][button class="btn" data-asset-qc="${escapeHtml(asset.id)}"]质检[/button][button class="btn" data-asset-model="${escapeHtml(asset.id)}"]模型[/button][button class="btn" data-asset-detail="${escapeHtml(asset.id)}"]详情[/button][/div][/td][/tr]`);
  }
  function scaleText(records){const text=String(records??'已接入');if(text==='已接入'||text==='待解析')return text;if(/条|Episode|小时|帧|GB|MB/.test(text))return escapeHtml(text);return escapeHtml(text)+' 条记录'}
  function assetFolderValue(asset){const explicit=[asset?.sourceRoot,asset?.sourceFolder].map(value=>String(value||'').replaceAll('\\','/').replace(/^\/+|\/+$/g,'')).filter(Boolean).join('/');if(explicit)return explicit;const relative=String(asset?.relativePath||asset?.name||'').replaceAll('\\','/'),parts=relative.split('/');parts.pop();return parts.join('/')}
  function renderAssetRows(){
    const body=document.getElementById('assetRows');if(!body)return;
    const query=(document.getElementById('assetSearch')?.value||'').toLowerCase(),type=document.getElementById('assetTypeFilter')?.value||'all',status=document.getElementById('assetStatusFilter')?.value||'all',model=document.getElementById('assetModelFilter')?.value||'all',bundleFilter=document.getElementById('assetBundleFilter')?.value||'all',folderFilter=document.getElementById('assetFolderFilter')?.value||'all';
    const assets=getAssets();
    const filteredRows=assets.filter(asset=>(type==='all'||asset.type===type)&&(status==='all'||asset.status===status)&&(model==='all'||asset.model===model)&&(bundleFilter==='all'||asset.bundleId===bundleFilter)&&(folderFilter==='all'||assetFolderValue(asset)===folderFilter)&&(`${asset.name} ${asset.scene} ${asset.model} ${asset.node} ${asset.taskId} ${asset.taskName} ${asset.relativePath||''} ${asset.bundleName||''}`.toLowerCase().includes(query)));currentAssetFilteredIds=filteredRows.map(asset=>asset.id);const activeFilterCount=[Boolean(query),type!=='all',status!=='all',model!=='all',bundleFilter!=='all',folderFilter!=='all'].filter(Boolean).length;const rows=filteredRows.slice(0,assetRenderLimit);
    body.innerHTML=rows.length?rows.map(assetRow).join(''):m('[tr][td colspan="8"][div class="empty-inline"]没有符合条件的资产，点击右上角「导入数据」开始[/div][/td][/tr]');
    if(filteredRows.length>assetRenderLimit)body.insertAdjacentHTML('beforeend',`<tr><td colspan="8"><div class="empty-inline" style="padding:14px"><button class="btn" id="assetLoadMore" type="button">显示更多资产（${rows.length}/${filteredRows.length}）</button></div></td></tr>`);
    if(assetPageMeta.hasMore)body.insertAdjacentHTML('beforeend','<tr><td colspan="8"><div class="empty-inline" style="padding:14px"><button class="btn" id="assetLoadRemote" type="button">从服务端加载更早资产</button></div></td></tr>');
    const paginationNotice=document.getElementById('assetPaginationNotice');if(paginationNotice)paginationNotice.innerHTML=`当前已加载 ${getAssets().length}/${assetPageMeta.total} 个资产${assetPageMeta.hasMore?'；更早资产可按需分页加载':'；全部资产已加载'}<span class="pagination-result"> · 当前筛选 ${filteredRows.length} 个</span>`;const clearFilters=document.getElementById('assetClearFilters');if(clearFilters){clearFilters.hidden=!activeFilterCount;const badge=clearFilters.querySelector('.count');if(badge)badge.textContent=String(activeFilterCount)};
    const remoteLoad=document.getElementById('assetLoadRemote');if(remoteLoad)remoteLoad.onclick=async()=>{remoteLoad.disabled=true;try{const response=await fetch(`/api/assets/page?offset=${getAssets().length}&limit=300`,{cache:'no-store'}),data=await response.json();if(!response.ok)throw new Error(data.error||'资产分页加载失败');const existing=new Set(getAssets().map(item=>item.id)),added=(data.assets||[]).filter(item=>!existing.has(item.id));saveAssets([...getAssets(),...added]);assetPageMeta={total:Number(data.total||getAssets().length),loaded:getAssets().length,hasMore:data.hasMore===true};renderAssetRows();showToast(`已加载 ${added.length} 个更早资产`)}catch(error){remoteLoad.disabled=false;showToast(error.message)}};
    const modelSelect=document.getElementById('assetModelFilter');
    if(modelSelect)modelSelect.innerHTML=m(`[option value="all"]全部模型[/option]`)+getModels().map(item=>m(`[option value="${escapeHtml(item.id)}"]${escapeHtml(item.id)}[/option]`)).join('')+m(`[option value="未关联"]未关联[/option]`);
    if(modelSelect)modelSelect.value=model;
    const bundleSelect=document.getElementById('assetBundleFilter'),bundles=[...new Map(assets.filter(asset=>asset.bundleId).map(asset=>[asset.bundleId,asset.bundleName||asset.bundleId])).entries()];
    if(bundleSelect)bundleSelect.innerHTML=m(`[option value="all"]全部数据包（${bundles.length}）[/option]`)+bundles.map(([id,name])=>m(`[option value="${escapeHtml(id)}"]${escapeHtml(name)}[/option]`)).join('');
    if(bundleSelect)bundleSelect.value=bundles.some(([id])=>id===bundleFilter)?bundleFilter:'all';
    const folderAssets=bundleFilter==='all'?assets:assets.filter(asset=>asset.bundleId===bundleFilter),folders=[...new Set(folderAssets.map(assetFolderValue).filter(Boolean))].sort((left,right)=>left.localeCompare(right,'zh-CN')),folderSelect=document.getElementById('assetFolderFilter');
    if(folderSelect)folderSelect.innerHTML=m(`[option value="all"]全部文件夹（${folders.length}）[/option]`)+folders.map(folder=>m(`[option value="${escapeHtml(folder)}"]${escapeHtml(folder)}[/option]`)).join('');
    if(folderSelect)folderSelect.value=folders.includes(folderFilter)?folderFilter:'all';
    const count=value=>assets.filter(asset=>asset.type===value).length;
    const setText=(id,value)=>{const node=document.getElementById(id);if(node)node.textContent=value};
    setText('assetKpiUmi',count('UMI'));setText('assetKpiEgo',count('EGO'));setText('assetKpiTele',count('遥操'));
    setText('assetKpiPending',assets.filter(asset=>['待质检','待深检','待补传'].includes(asset.status)||!asset.lastQcAt).length);
    body.querySelectorAll('.ext-asset-row').forEach(row=>{const cell=document.createElement('td'),input=document.createElement('input');input.type='checkbox';input.className='asset-select';input.value=row.dataset.id;input.checked=selectedAssetIds.has(row.dataset.id);input.title='选择资产';input.onclick=event=>event.stopPropagation();input.onchange=()=>{if(input.checked)selectedAssetIds.add(input.value);else selectedAssetIds.delete(input.value);updateAssetBulkControls()};cell.appendChild(input);row.prepend(cell)});
    body.querySelectorAll('.ext-asset-row').forEach(row=>{
      row.onclick=()=>openAssetDrawer(row.dataset.name);
      row.querySelector('[data-asset-detail]').onclick=event=>{event.stopPropagation();openAssetDrawer(row.dataset.name)};
      row.querySelector('[data-asset-qc]').onclick=event=>{event.stopPropagation();runSingleAssetQc(row.dataset.id)};
      row.querySelector('[data-asset-model]').onclick=event=>{event.stopPropagation();openModelPicker(row.dataset.id)};
      if(authUser?.canDeleteData===true){const actions=row.querySelector('.row-actions'),button=document.createElement('button');button.className='btn danger';button.title='删除资产';button.innerHTML='<i data-lucide="trash-2"></i>删除';button.onclick=event=>{event.stopPropagation();deleteAsset(row.dataset.id)};actions?.appendChild(button)}
    });
    const loadMore=document.getElementById('assetLoadMore');if(loadMore)loadMore.onclick=()=>{assetRenderLimit+=300;renderAssetRows()};
    ensureAssetBulkControls();updateAssetBulkControls();
    lucide.createIcons();
  }
  function bindAssetsPage(){
    const importButton=document.getElementById('assetImportBtn');
    if(importButton)importButton.onclick=startImportWizard;
    const pending=document.getElementById('assetQcPending');
    if(pending)pending.onclick=async()=>{pending.disabled=true;try{const batch=await createQcBatch('待质检数据','标准质检','全部模型');if(!batch){showToast('当前没有待质检数据');return}renderAssetRows();showToast(`证据型质检完成：通过率 ${batch.passRate}%，发现 ${batch.issueCount} 个问题`)}catch(error){showToast(error.message)}finally{pending.disabled=false}};
    const exportButton=document.getElementById('assetExportBtn');
    if(exportButton)exportButton.onclick=()=>downloadCsv('data-assets.csv',getAssets().map(asset=>({资产名称:asset.name,类型:asset.type,采集场景:asset.scene,生产任务编号:asset.taskId||'',生产任务名称:asset.taskName||'',规模:asset.records,采集节点:asset.node,关联模型:asset.model,质量评分:asset.score||'',质检状态:asset.status,质检模板:asset.qcTemplate,标注状态:asset.annotationStatus,导入时间:asset.createdAt})));
    const clearFilters=document.getElementById('assetClearFilters');if(clearFilters)clearFilters.onclick=()=>{const search=document.getElementById('assetSearch');if(search)search.value='';['assetTypeFilter','assetStatusFilter','assetModelFilter','assetBundleFilter','assetFolderFilter'].forEach(id=>{const node=document.getElementById(id);if(node)node.value='all'});assetRenderLimit=300;renderAssetRows()};
    ['assetSearch','assetTypeFilter','assetStatusFilter','assetModelFilter','assetBundleFilter','assetFolderFilter'].forEach(id=>{const node=document.getElementById(id);if(node)node.addEventListener(id==='assetSearch'?'input':'change',()=>{assetRenderLimit=300;if(id==='assetBundleFilter'){const folder=document.getElementById('assetFolderFilter');if(folder)folder.value='all'}renderAssetRows()})});
    renderAssetRows();
  }
  function openAssetDrawer(name){
    const asset=findAsset(name);if(!asset){setDrawerData(name,'UMI');openDrawer('数据资产详情');return}
    setDrawerData(asset.name,asset.type,asset.records);openDrawer('数据资产详情');
    const qcNode=document.getElementById('qcText'),syncNode=document.getElementById('detailSync');
    if(qcNode&&asset.qcLimitations?.length)qcNode.textContent=`${asset.status||'待质检'} · ${asset.lastQcAt||''} · 未验证：${asset.qcLimitations.join('；')}`;
    if(syncNode&&Number.isFinite(asset.qcDetail?.sync))syncNode.textContent=`${asset.qcDetail.sync.toFixed(1)}%`;
  }
  async function runSingleAssetQc(assetId){
    const asset=getAssets().find(item=>item.id===assetId);if(!asset)return;
    try{const batch=await createQcBatch('指定资产',asset.qcTemplate||'标准质检','全部模型',[assetId]);if(!batch){showToast('资产不存在或不在检测范围');return}renderAssetRows();const result=batch.results[0];showToast(`${asset.name}：${result.status}${result.score==null?'':` · ${result.score} 分`} · ${result.issues.length} 个问题`)}catch(error){showToast(error.message)}
  }
  async function deleteAsset(assetId){
    const asset=getAssets().find(item=>item.id===assetId);if(!asset)return;
    if(!window.confirm(`确定删除资产“${asset.name}”吗？这会同时删除服务端原始文件、问题单、标注任务和质检结果，且不可恢复。`))return;
    try{const response=await fetch(`/api/assets/${encodeURIComponent(assetId)}`,{method:'DELETE'}),data=await response.json();if(!response.ok)throw new Error(data.error||'资产删除失败');saveAssets(getAssets().filter(item=>item.id!==assetId));await syncServerState();moduleTemplates.assets=assetsTemplate();showPage('assets');showToast(`资产 ${asset.name} 已删除`)}catch(error){showToast(error.message||'资产删除失败')}
  }
  function updateAssetBulkControls(){const count=selectedAssetIds.size,badge=document.getElementById('assetBulkCount'),button=document.getElementById('assetBulkDelete'),bundleFilter=document.getElementById('assetBundleFilter')?.value||'all',folderFilter=document.getElementById('assetFolderFilter')?.value||'all';if(badge)badge.textContent=`已选择 ${count} 个`;if(button)button.disabled=!count;const batch=document.getElementById('assetDeleteBatch'),folder=document.getElementById('assetDeleteFolder');if(batch)batch.disabled=bundleFilter==='all';if(folder)folder.disabled=folderFilter==='all';document.querySelectorAll('.asset-select').forEach(input=>{input.checked=selectedAssetIds.has(input.value)})}
  function ensureAssetBulkControls(){if(authUser?.canDeleteData!==true)return;const toolbar=document.querySelector('#moduleContent .ext-toolbar');if(!toolbar||document.getElementById('assetBulkActions'))return;const box=document.createElement('div');box.id='assetBulkActions';box.style.cssText='display:flex;align-items:center;gap:6px;margin-left:auto;flex-wrap:wrap';box.innerHTML='<span id="assetBulkCount" style="color:#7e8da3;font-size:12px">已选择 0 个</span><button class="btn" id="assetSelectAll" type="button">全选当前</button><button class="btn" id="assetClearAll" type="button">清除选择</button><button class="btn danger" id="assetBulkDelete" type="button" disabled><i data-lucide="trash-2"></i>删除勾选</button><button class="btn danger" id="assetDeleteBatch" type="button" disabled>删除当前批次</button><button class="btn danger" id="assetDeleteFolder" type="button" disabled>删除当前文件夹</button>';toolbar.appendChild(box);document.getElementById('assetSelectAll').onclick=()=>{currentAssetFilteredIds.forEach(id=>selectedAssetIds.add(id));updateAssetBulkControls()};document.getElementById('assetClearAll').onclick=()=>{selectedAssetIds.clear();updateAssetBulkControls()};document.getElementById('assetBulkDelete').onclick=()=>batchDeleteAssets([...selectedAssetIds]);document.getElementById('assetDeleteBatch').onclick=()=>{const bundleId=document.getElementById('assetBundleFilter').value;deleteAssetScope({bundleId},`数据包 ${bundleId}`)};document.getElementById('assetDeleteFolder').onclick=()=>{const bundleId=document.getElementById('assetBundleFilter').value,folder=document.getElementById('assetFolderFilter').value;deleteAssetScope({...(bundleId!=='all'?{bundleId}:{}),folder},`文件夹 ${folder}`)};lucide.createIcons()}
  async function deleteAssetScope(payload,label){if(!window.confirm(`确定删除${label}中的全部资产吗？这会删除服务端原始文件、问题单、标注记录和质检结果，且不可恢复。`))return;try{const response=await fetch('/api/assets/bulk-delete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}),data=await response.json();if(!response.ok)throw new Error(data.error||'批量删除失败');selectedAssetIds.clear();saveAssets(data.assets||getAssets().filter(item=>!data.removed?.includes(item.id)));await syncServerState();moduleTemplates.assets=assetsTemplate();showPage('assets');showToast(`已删除 ${data.removedCount||0} 个资产 · ${data.scope||label}`)}catch(error){showToast(error.message||'批量删除失败')}}
  async function batchDeleteAssets(ids){if(!ids?.length)return;if(ids.length>500){const bundleId=document.getElementById('assetBundleFilter')?.value||'all',folder=document.getElementById('assetFolderFilter')?.value||'all';if(bundleId!=='all'||folder!=='all')return deleteAssetScope({...(bundleId!=='all'?{bundleId}:{}),...(folder!=='all'?{folder}:{})},bundleId!=='all'?`数据包 ${bundleId}`:`文件夹 ${folder}`);showToast('单次勾选删除上限为 500 个；请先按数据包或文件夹筛选后再整批删除');return}if(!window.confirm(`确定批量删除 ${ids.length} 个资产吗？将同时删除服务端原始文件及关联质检记录，且不可恢复。`))return;const button=document.getElementById('assetBulkDelete');if(button)button.disabled=true;try{const response=await fetch('/api/assets/bulk-delete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids})}),data=await response.json();if(!response.ok)throw new Error(data.error||'批量删除失败');selectedAssetIds.clear();saveAssets(getAssets().filter(item=>!ids.includes(item.id)));await syncServerState();moduleTemplates.assets=assetsTemplate();showPage('assets');showToast(`已批量删除 ${data.removedCount||ids.length} 个资产`)}catch(error){if(button)button.disabled=false;showToast(error.message||'批量删除失败')}}
  function detectType(name){
    const text=String(name).toLowerCase();
    if(/umi/.test(text))return {type:'UMI',reason:'文件名包含 UMI',confident:true};
    if(/ego|first[-_]?person|egocentric/.test(text))return {type:'EGO',reason:'文件名包含 EGO',confident:true};
    if(/teleop|tele|遥操|lerobot(?:[._-]?v?2)?|joint(?:[_-]?state)?|master|slave|op-|op_/.test(text))return {type:'遥操',reason:'目录或文件名包含遥操、LeRobot、joint 或控制流关键字',confident:true};
    return {type:'',reason:'未识别到类型关键字',confident:false};
  }
  function importPathParts(file){return String(file.webkitRelativePath||file.name||'').split(/[/\\]+/).filter(Boolean)}
  function detectImportGroup(file){
    const parts=importPathParts(file),folders=parts.slice(0,-1).map(part=>part.toLowerCase()),name=String(file.name||parts.at(-1)||'').toLowerCase();
    if(folders.some(part=>/^(meta|mata|metadata|config|configs|calib|calibration)$/.test(part)))return 'meta';
    if(folders.some(part=>/^(video|videos|image|images|camera|cameras|media|rgb|depth)$/.test(part)))return 'media';
    if(folders.some(part=>/^(data|trajectory|trajectories|record|records|state|states|action|actions)$/.test(part)))return 'trajectory';
    if(/\.(mp4|mov|webm|avi|mkv|jpg|jpeg|png)$/.test(name))return 'media';
    if(/(^|[_-])(info|stats|schema|modality|manifest|task|episodes?|annotations?)([_\-.]|$)/.test(name))return 'meta';
    return 'trajectory';
  }
  function isImportNoise(file){const name=String(file.name||'').toLowerCase();return !name||name==='thumbs.db'||name==='desktop.ini'||name==='.ds_store'||name.startsWith('._')}
  function analyzeImportFolder(files,roles=[]){
    const paths=files.map(importPathParts),roots=[...new Set(paths.filter(parts=>parts.length>1).map(parts=>parts[0]))],rootName=roots.length===1?roots[0]:'',topFolders=[...new Set(paths.flatMap(parts=>parts.length>2?[parts[1]]:[]))],counts=Object.fromEntries(IMPORT_GROUPS.map(group=>[group.id,0]));
    files.forEach((file,index)=>{const role=roles[index]||detectImportGroup(file);if(counts[role]!=null)counts[role]+=1});
    return {rootName,roots,topFolders,counts,complete:IMPORT_GROUPS.every(group=>counts[group.id]>0),structured:rootName&&topFolders.length>0};
  }
  function importRoleOptions(selected){return IMPORT_GROUPS.map(group=>`[option value="${group.id}"${group.id===selected?' selected':''}]${group.label}[/option]`).join('')}
  function importFileRow(file,index,role){
    const path=file.webkitRelativePath&&file.webkitRelativePath!==file.name?` · ${escapeHtml(file.webkitRelativePath)}`:'';
    const group=IMPORT_GROUPS.find(item=>item.id===role)||IMPORT_GROUPS[1];
    return `[div class="import-file"][div class="import-file-main"][b]${escapeHtml(file.name)}[/b][small class="ok"]${(file.size/1048576).toFixed(2)} MB${path} · 当前归入${group.label}[/small][/div][select class="filter-select import-role" data-index="${index}">${importRoleOptions(role)}</select][button class="btn" type="button" data-remove-file="${index}" style="padding:5px 8px"]移除[/button][/div]`;
  }
  function importPresetSpec(type,preset){return (IMPORT_PRESETS[type]||[]).find(item=>item.id===preset)||formatPreset('single')}
  function refreshImportPreset(state){
    if(!state)return null;
    const catalog=IMPORT_PRESETS[state.type]||FORMAT_IMPORT_PRESETS, availablePresetIds=catalog.map(item=>item.id), detector=globalThis.PlatformImportDetection;
    let detection;
    if(detector?.resolvePreset){detection=detector.resolvePreset({files:state.files||[],roles:state.roles||[],mode:state.presetMode==='manual'?'manual':'auto',manualPreset:state.preset,availablePresetIds});}
    else {
      const names=(state.files||[]).map(file=>String(file.name||'').toLowerCase()), hdf5=names.some(name=>/\.(h5|hdf5)$/.test(name)), mcap=names.some(name=>/\.(mcap|bag)$/.test(name)), parquet=names.some(name=>/\.parquet$/.test(name));
      const automaticPreset=hdf5?'hdf5':mcap?'mcap':parquet?'parquet':'single', available=new Set(availablePresetIds), manual=state.presetMode==='manual'&&available.has(state.preset), preset=manual?state.preset:available.has(automaticPreset)?automaticPreset:'single';
      detection={preset,mode:manual?'manual':'auto',automaticPreset,format:automaticPreset==='hdf5'?'HDF5':automaticPreset==='mcap'?'MCAP':automaticPreset==='parquet'?'Parquet':'通用',confidence:automaticPreset==='single'?'low':'high',reason:hdf5?'检测到 HDF5 文件。':mcap?'检测到 MCAP / ROS Bag 文件。':parquet?'检测到 Parquet 文件。':'使用兼容导入模式。'};
    }
    state.preset=detection.preset;state.presetMode=detection.mode;state.presetResolution=detection;
    return detection;
  }
  function importBundleSummary(state){
    return IMPORT_GROUPS.map(group=>`[div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 10px;border:1px solid rgba(120,150,190,.18);border-radius:7px;background:rgba(15,30,52,.36)"][div style="min-width:0"][b]${group.label}[/b][small style="display:block;color:#8f9db1;margin-top:2px"]${group.hint}[/small][/div][div style="display:flex;gap:6px;flex-shrink:0"][button class="btn" type="button" data-add-group="${group.id}" style="padding:5px 8px"]添加文件[/button][button class="btn" type="button" data-add-folder="${group.id}" style="padding:5px 8px"]选择文件夹[/button][/div][/div]`).join('');
  }
  function addImportFiles(role,files){
    const state=globalThis.importWizardState;if(!state)return;
    captureImportDraft();
    const existing=new Set(state.files.map(file=>`${file.webkitRelativePath||file.name}|${file.size}|${file.lastModified||0}`));
    [...files].forEach(file=>{const key=`${file.webkitRelativePath||file.name}|${file.size}|${file.lastModified||0}`;if(existing.has(key))return;existing.add(key);state.files.push(file);state.roles.push(role)});
    refreshImportPreset(state);
    renderImportWizard();showToast(`已加入 ${role==='meta'?'meta':role==='trajectory'?'data':'video'} 文件组`);
  }
  function openImportGroupPicker(role,folder=false){
    const input=document.createElement('input');input.type='file';input.multiple=true;input.accept='.json,.jsonl,.csv,.parquet,.mcap,.bag,.h5,.hdf5,.npz,.yaml,.yml,.toml,.mp4,.mov,.webm,.avi,.jpg,.jpeg,.png,.zip';
    if(folder){input.setAttribute('webkitdirectory','');input.setAttribute('directory','');}
    input.style.display='none';document.body.appendChild(input);input.onchange=()=>{if(input.files?.length)addImportFiles(role,input.files);input.remove()};input.click();
  }
  function captureImportDraft(){
    const state=globalThis.importWizardState;if(!state)return;
    ['importScene','importNode','importTask','importModel','importTemplate','importAnnotation','importRunQc','importBundleName'].forEach(id=>{const node=document.getElementById(id);if(node)state.draft[id]=node.value});
  }
  function renderImportWizard(){
    const state=globalThis.importWizardState;if(!state)return;
    const detection=refreshImportPreset(state),type=state.type,presetSpec=importPresetSpec(type,state.preset),draft=state.draft||{},box=document.getElementById('importWizard'),folder=analyzeImportFolder(state.files,state.roles),automaticSpec=importPresetSpec(type,detection?.automaticPreset);
    const rows=state.files.slice(0,20).map((file,index)=>importFileRow(file,index,state.roles[index])).join('');
    const typeOptions=`[option value=""${type?'':' selected'}]请选择数据类型[/option]`+DATA_TYPES.map(item=>`[option value="${item}"${item===type?' selected':''}]${item}[/option]`).join('');
    const presetCatalog=IMPORT_PRESETS[type]||FORMAT_IMPORT_PRESETS,confidenceLabel={high:'高置信度',medium:'中置信度',low:'低置信度'}[detection?.confidence]||'待判断';
    const autoOption=`[option value="__auto__"${state.presetMode!=='manual'?' selected':''}]自动识别 · ${escapeHtml(automaticSpec?.label||'兼容导入')}（${confidenceLabel}）[/option]`;
    const presetOptions=autoOption+presetCatalog.map(item=>`[option value="${item.id}"${state.presetMode==='manual'&&item.id===state.preset?' selected':''}]${escapeHtml(item.label)}[/option]`).join('');
    const modelOptions=getModels().map(item=>`[option value="${escapeHtml(item.id)}"]`).join('');
    const registeredNodes=extRead('embodiedNodes',[]),nodeOptions=['[option value="未绑定"]未绑定采集节点[/option]',...registeredNodes.map(node=>`[option value="${escapeHtml(node.id)}"${node.id===draft.importNode?' selected':''}]${escapeHtml(node.id)} · ${escapeHtml(node.type)} · ${escapeHtml(node.site)} · ${escapeHtml(node.status)}[/option]`)].join('');
    const activeTasks=readStore(storageKey.tasks).filter(task=>!['待验收','已完成'].includes(task.status)),taskOptions=['[option value=""]不归属采集任务[/option]',...activeTasks.map(task=>`[option value="${escapeHtml(task.id)}"${task.id===draft.importTask?' selected':''}]${escapeHtml(task.id)} · ${escapeHtml(task.type)} · ${escapeHtml(task.name)}[/option]`)].join('');
    box.innerHTML=m(`
      [div class="search-box" style="width:min(820px,calc(100vw - 30px))"]
        [div class="popover-head"][span]总文件夹导入[/span][button class="close" id="importWizardClose"][i data-lucide="x"][/i][/button][/div]
        [div style="padding:17px;max-height:70vh;overflow:auto"]
          [div class="issue-evidence" style="margin-bottom:16px"][b]${folder.rootName?`已识别根目录：${escapeHtml(folder.rootName)}`:'请添加数据集文件' }[/b][span]${folder.structured?`子目录：${escapeHtml(folder.topFolders.join('、'))}`:'系统将依据目录名和文件格式识别分组'}[/span][p]${folder.complete?'meta、data、video 三组已自动识别完整':'仍缺少部分 meta、data 或 video 分组'}</p][/div]
          [div class="panel-title" style="font-size:12px"]1. 数据类型与格式预设[/div]
          [div class="panel-sub" style="margin-bottom:11px"]系统根据目录名、扩展名和三组结构判断数据类型与数据包预设；数据类型和预设均可手动切换。[/div]
          [div class="form-row"][div][label]数据类型 <span style="color:#eea76a">*</span>[/label][select class="select" style="width:100%" id="importDataType"]${typeOptions}[/select][/div][div][label]数据包预设 <span style="color:#eea76a">*</span>[/label][select class="select" style="width:100%" id="importPreset"]${presetOptions||'[option]请选择数据类型[/option]'}[/select][/div][/div]
          [div class="issue-evidence" style="margin:10px 0 14px"][b]${state.presetMode==='manual'?'手动覆盖':'自动识别'} · ${escapeHtml(automaticSpec?.label||presetSpec.label)}[/b][span]${confidenceLabel} · 当前预设：${escapeHtml(presetSpec.label)}[/span][p]${escapeHtml(detection?.reason||'等待文件识别')}[/p][/div]
          [div class="panel-sub" style="margin:8px 0 14px"]${escapeHtml(presetSpec.description||'')} ${presetSpec.required?'必须包含三组文件后才能提交。':'允许单组或多组文件；手动选择后会保持覆盖。'}[/div]
          [div class="panel-title" style="font-size:12px"]2. 文件分组 <button class="btn" style="float:right;padding:4px 9px;font-size:11px" id="importAutoGroup" type="button">按路径自动分组</button>[/div]
          [div class="panel-sub" style="margin-bottom:11px"]已按相对路径自动识别 meta、data、video/videos 子目录。只有目录命名不规范时才需要在下方手工调整或补充文件。[/div]
          [div class="panel-sub" style="margin:4px 0 8px"]仅预览前 20 项；大批量文件由系统自动分组，不在界面逐项加载。[/div]
          [div class="check-list" style="padding:0"]${rows}[/div]
          [div style="display:grid;gap:7px;margin-top:10px"]${importBundleSummary(state)}[/div]
          [details class="import-advanced"][summary]高级设置（可选） · 批次信息、节点、模型和质检策略[/summary]
          [div class="panel-title" style="font-size:12px;margin-top:15px"]3. 批次信息（应用到本次全部文件）[/div]
          [div class="ext-form" style="padding:0"]
            [div class="form-row"][div][label]数据包名称[/label][input class="input" style="width:100%" id="importBundleName" value="${escapeHtml(draft.importBundleName||'')}" placeholder="例如：teleop_assembly_2026-09-23" /][/div][div][label]采集场景[/label][input class="input" style="width:100%" id="importScene" value="${escapeHtml(draft.importScene||'')}" placeholder="例如：双臂装配" /][/div][/div]
            [div class="form-row"][div][label]采集节点[/label][select class="select" style="width:100%" id="importNode"]${nodeOptions}[/select][/div][div][label]归属采集任务[/label][select class="select" style="width:100%" id="importTask"]${taskOptions}[/select][/div][/div]
            [div class="form-row"][div][label]模型编号（可选）[/label][input class="input" style="width:100%" id="importModel" list="importModelSuggestions" value="${escapeHtml(draft.importModel==='未关联'?'':draft.importModel||'')}" placeholder="输入实际模型编号" /][datalist id="importModelSuggestions"]${modelOptions}[/datalist][/div][div][label]质检模板[/label][select class="select" style="width:100%" id="importTemplate">${QC_TEMPLATES.map(name=>`[option${name===(draft.importTemplate||'标准质检')?' selected':''}]${name}[/option]`).join('')}[/select][/div][/div]
            [div class="form-row"][div][label]标注状态[/label][select class="select" style="width:100%" id="importAnnotation">${['未标注','标注中','已标注'].map(name=>`[option${name===(draft.importAnnotation||'未标注')?' selected':''}]${name}[/option]`).join('')}</select>[/div][div][label]导入后立即质检[/label][select class="select" style="width:100%" id="importRunQc"><option value="yes"${(draft.importRunQc||'yes')==='yes'?' selected':''}>是，导入后自动质检</option><option value="no"${draft.importRunQc==='no'?' selected':''}>否，稍后手动质检</option></select>[/div][/div]
          [/div][/details]
        [/div]
        [div class="modal-foot"][button class="btn" id="importWizardCancel" type="button"]取消[/button][button class="btn primary" id="importWizardSubmit" type="button"][i data-lucide="package-plus"][/i]确认导入数据包[/button][/div]
      [/div]`);
    box.classList.add('show');lucide.createIcons();
    document.getElementById('importWizardClose').onclick=()=>box.classList.remove('show');
    document.getElementById('importWizardCancel').onclick=()=>box.classList.remove('show');
    document.getElementById('importDataType').onchange=event=>{captureImportDraft();state.type=event.target.value;refreshImportPreset(state);renderImportWizard()};
    document.getElementById('importPreset').onchange=event=>{captureImportDraft();if(event.target.value==='__auto__')state.presetMode='auto';else{state.preset=event.target.value;state.presetMode='manual'}refreshImportPreset(state);renderImportWizard()};
    document.querySelectorAll('.import-role').forEach(select=>select.onchange=event=>{state.roles[Number(event.target.dataset.index)]=event.target.value;renderImportWizard()});
    document.querySelectorAll('[data-remove-file]').forEach(button=>button.onclick=()=>{captureImportDraft();const index=Number(button.dataset.removeFile);state.files.splice(index,1);state.roles.splice(index,1);refreshImportPreset(state);renderImportWizard()});
    document.querySelectorAll('[data-add-group]').forEach(button=>button.onclick=()=>openImportGroupPicker(button.dataset.addGroup,false));
    document.querySelectorAll('[data-add-folder]').forEach(button=>button.onclick=()=>openImportGroupPicker(button.dataset.addFolder,true));
    document.getElementById('importAutoGroup').onclick=()=>{state.roles=state.files.map(file=>detectImportGroup(file));refreshImportPreset(state);renderImportWizard();showToast('已按文件路径和扩展名自动完成分组')};
    document.getElementById('importWizardSubmit').onclick=confirmImport;
  }
  function openImportWizard(files){
    const list=[...files].filter(file=>!isImportNoise(file));if(!list.length){showToast('所选文件夹没有可导入的数据文件');return}
    const roles=list.map(file=>detectImportGroup(file)),folder=analyzeImportFolder(list,roles),detectSource=[folder.rootName,...folder.topFolders,...list.slice(0,20).map(file=>file.name)].join(' '),detected=detectType(detectSource),type=detected.confident?detected.type:'';
    const state={files:list,roles,type,typeDetection:detected,preset:'single',presetMode:'auto',draft:{importBundleName:folder.rootName||'',importScene:folder.rootName||'',importTemplate:'标准质检',importAnnotation:'未标注',importRunQc:'yes'},folder};
    refreshImportPreset(state);globalThis.importWizardState=state;
    renderImportWizard();
  }
  function startImportWizard(){
    const input=document.createElement('input');input.type='file';input.multiple=true;input.setAttribute('webkitdirectory','');input.setAttribute('directory','');input.style.display='none';document.body.appendChild(input);
    input.onchange=()=>{const files=input.files?[...input.files]:[];input.remove();if(files.length)openImportWizard(files)};
    input.oncancel=()=>input.remove();input.click();
  }
  async function confirmImport(){
    const state=globalThis.importWizardState||{files:[],roles:[],type:'',preset:'single',draft:{}};
    captureImportDraft();
    refreshImportPreset(state);
    const files=state.files,type=state.type,preset=state.preset,presetSpec=importPresetSpec(type,preset),roleCounts=Object.fromEntries(IMPORT_GROUPS.map(group=>[group.id,0]));state.roles.forEach(role=>{if(roleCounts[role]!=null)roleCounts[role]+=1});
    if(!files.length){showToast('请至少添加一个数据文件或文件夹');return}
    const hdf5Count=files.filter(file=>/\.(?:h5|hdf5)$/i.test(file.name)).length;
    if(hdf5Count>200&&hdf5Count===files.length){showToast(`检测到 ${hdf5Count} 个逐帧 HDF5 文件，请改用“服务端目录导入”，避免创建 ${hdf5Count} 个浏览器上传任务`);return}
    if(!type){showToast('请选择本批数据的真实类型（UMI、EGO 或遥操）');document.getElementById('importDataType')?.focus();return}
    const missingRoles=presetSpec.required?IMPORT_GROUPS.filter(group=>!roleCounts[group.id]):[];
    if(missingRoles.length){showToast(`${presetSpec.label}缺少：${missingRoles.map(group=>group.label).join('、')}，请为每组至少选择一个文件`);return}
    const folder=analyzeImportFolder(files,state.roles),scene=document.getElementById('importScene').value.trim()||'本地导入',node=document.getElementById('importNode').value,taskId=document.getElementById('importTask').value,task=readStore(storageKey.tasks).find(item=>item.id===taskId),registeredNode=extRead('embodiedNodes',[]).find(item=>item.id===node),model=document.getElementById('importModel').value.trim()||'未关联',template=document.getElementById('importTemplate').value,annotationStatus=document.getElementById('importAnnotation').value,autoQc=document.getElementById('importRunQc').value==='yes',bundleId=state.resumeBundleId||'BND-'+Date.now().toString(36).toUpperCase(),bundleName=document.getElementById('importBundleName').value.trim()||folder.rootName||`${type}-${preset}-${new Date().toISOString().slice(0,10)}`;
    if(task&&task.type!==type){showToast(`采集任务 ${task.id} 仅接收 ${task.type} 数据`);return}
    if(registeredNode&&registeredNode.type!==type){showToast(`采集节点 ${node} 仅接收 ${registeredNode.type} 数据`);return}
    const linkedModel=modelOf(model);if(linkedModel&&linkedModel.type!==type){showToast(`模型 ${model} 仅支持 ${linkedModel.type} 数据，请调整数据类型或模型`);return}
    const draftKey=`embodiedImportDraft:${authUser.id}`,fingerprint=importFileFingerprint(files),prior=extRead(draftKey,null);
    if(prior&&prior.version===2&&prior.fingerprint===fingerprint&&prior.type===type&&!state.resumeBundleId){state.resumeBundleId=prior.bundleId;state.draftFingerprint=fingerprint;return confirmImport()}
    if(prior&&!prior.version&&prior.type===type&&Array.isArray(prior.assetIds)&&prior.assetIds.length===files.length&&!state.resumeBundleId){
      const legacyFingerprint=files.map(file=>`${file.webkitRelativePath||file.name}|${file.size}|${file.lastModified}`).join('\n');
      if(prior.fingerprint===legacyFingerprint){state.resumeBundleId=prior.bundleId;state.assetIds=prior.assetIds;state.draftFingerprint=fingerprint;state.legacyDraft=true;return confirmImport()}
    }
    if(state.draftFingerprint&&state.draftFingerprint!==fingerprint){state.resumeBundleId='';state.assetIds=null;state.legacyDraft=false;state.draftFingerprint=fingerprint;return confirmImport()}
    state.draftFingerprint=fingerprint;state.resumeBundleId=state.resumeBundleId||bundleId;state.assetIds=state.assetIds||importAssetIds(state.resumeBundleId,files.length);
    if(!state.legacyDraft)extWrite(draftKey,{version:2,fingerprint,type,bundleId:state.resumeBundleId});
    const button=document.getElementById('importWizardSubmit');button.disabled=true;button.textContent='正在解析并上传数据包…';
    const seededRecords=files.map((file,index)=>{const role=state.roles[index],roleInfo=IMPORT_GROUPS.find(group=>group.id===role)||IMPORT_GROUPS[1],relativePath=file.webkitRelativePath||file.name,pathParts=importPathParts(file);return{__registered:true,id:state.assetIds[index],name:file.name,type,size:file.size,format:(file.name.split('.').pop()||'file').toUpperCase(),records:'已接入',inspection:null,mediaMetadata:null,scene,node,taskId,taskName:task?.name||'',model,qcTemplate:template,annotationStatus,createdAt:nowLabel(),score:0,status:'待质检',lastQcAt:'',bundleId,bundleName,bundlePreset:preset,bundlePresetSource:state.presetMode,bundlePresetReason:state.presetResolution?.reason||'',bundleRole:role,bundleRoleLabel:roleInfo.label,bundleFileIndex:index+1,bundleFileCount:files.length,relativePath,sourceRoot:folder.rootName||'',sourceFolder:pathParts.length>2?pathParts[1]:role}});
    let registrationPromise=null;
    const ensureAssetsRegistered=()=>registrationPromise||=(async()=>{const response=await rawFetch('/api/assets/batch',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({bundleId,compact:true,assets:seededRecords.map(({__registered,...record})=>record)})}),data=await response.json();if(!response.ok)throw new Error(data.error||'批量登记数据资产失败');return true})();
    const results=new Array(files.length),active=new Map(),deferred=[],totalBytes=files.reduce((sum,file)=>sum+file.size,0),uploadStarted=Date.now();let annotationAnalysis=null,created=[],cursor=0,completed=0,finishedBytes=0,failure=null;
    const renderUploadProgress=()=>{const transferred=finishedBytes+[...active.values()].reduce((sum,value)=>sum+value,0),ratio=transferred/Math.max(1,totalBytes),percent=ratio>=0.1?Math.round(ratio*100):Number((ratio*100).toFixed(2)),rate=transferred/Math.max(0.25,(Date.now()-uploadStarted)/1000)/1048576;button.textContent=`正在上传 · ${percent}% · ${rate.toFixed(1)} MB/s`};
    const worker=async()=>{
      while(!failure){
        const index=cursor++;if(index>=files.length)return;
        const file=files[index],role=state.roles[index],roleInfo=IMPORT_GROUPS.find(group=>group.id===role)||IMPORT_GROUPS[1];active.set(index,0);renderUploadProgress();
        try{
          let records='已接入',inspection=null;try{const summary=await summarizeImport(file);records=summary.records;inspection=summary.inspection||null}catch{records='已接入'}
          const mediaMetadata=await inspectMediaFile(file),localRecord={...seededRecords[index],records,inspection,mediaMetadata};
          const uploadRecord=globalThis.platformUploadAsset?await globalThis.platformUploadAsset(file,localRecord,progress=>{active.set(index,progress.offset);renderUploadProgress()},{deferComplete:true,session:startedUploads.get(state.assetIds[index])}):null;
          if(uploadRecord?.deferred)deferred.push({index,localRecord,session:uploadRecord.session});
          else results[index]=uploadRecord?{...localRecord,...uploadRecord}:localRecord;
          finishedBytes+=file.size;completed++;active.delete(index);renderUploadProgress();
        }catch(error){failure||=error;active.delete(index);renderUploadProgress();return}
      }
    };
    try{
      button.textContent='正在准备上传任务…';
      await ensureAssetsRegistered();
      const prepared=await rawFetch('/api/uploads/batch-start',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({files:files.map((file,index)=>({assetId:state.assetIds[index],name:file.name,size:file.size,key:uploadKey(file)}))})}),preparedData=await prepared.json();
      if(!prepared.ok)throw new Error(preparedData.error||'创建批量上传任务失败');
      const startedUploads=new Map((preparedData.uploads||[]).map(upload=>[upload.assetId,upload]));
      if(startedUploads.size!==files.length)throw new Error('批量上传任务创建不完整');
      await Promise.all(Array.from({length:Math.min(6,files.length)},worker));if(failure)throw failure;
      let finalized=0;
      button.textContent=`正在校验并入库 · 0/${deferred.length}`;
      for(let start=0;start<deferred.length;start+=1000){
        const batch=deferred.slice(start,start+1000),response=await rawFetch('/api/uploads/complete-batch',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sessionIds:batch.map(item=>item.session.id)})}),data=await response.json();
        if(!response.ok)throw new Error(data.error||'批量校验入库失败');
        const assets=new Map((data.assets||[]).map(asset=>[asset.id,asset]));
        for(const item of batch){const asset=assets.get(item.localRecord.id);if(!asset)throw new Error(`文件 ${item.localRecord.name} 入库结果缺失`);results[item.index]={...item.localRecord,...asset};syncLocalUploadTask({...item.session,status:'complete'},'succeeded');finalized++}
        button.textContent=`正在校验并入库 · ${finalized}/${deferred.length}`;
        await new Promise(resolve=>setTimeout(resolve,0));
      }
      created=results.filter(Boolean);
    }catch(error){button.disabled=false;button.textContent='继续上传未完成文件';await syncServerState();showToast(`${error.message||'上传失败'}；已上传文件和分片已保留。刷新后重新选择同一文件夹可续传。`);return}
    try{const response=await rawFetch('/api/imports/analyze',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({bundleId})}),data=await response.json();if(response.ok)annotationAnalysis=data}catch(error){console.warn('[platform-import] annotation analysis unavailable',error.message)}
    localStorage.removeItem(draftKey);
    saveAssets([...getAssets().filter(asset=>!created.some(item=>item.id===asset.id)),...created]);addAudit('导入数据包',bundleName,`${created.length} 个文件 · ${type} · ${presetSpec.label} · ${state.presetMode==='manual'?'手动预设':'自动识别'} · ${bundleId} · 任务 ${taskId||'未关联'} · 模型 ${model}`);document.getElementById('importWizard').classList.remove('show');if(currentPage==='assets')showPage('assets');
    let message=`已导入数据包「${bundleName}」：${created.length} 个文件，${type}`;
    if(annotationAnalysis?.imported)message+=` · 自动标注 ${annotationAnalysis.imported}/${annotationAnalysis.episodes||annotationAnalysis.imported} 个 Episode`;
    if(autoQc){const batch=await createQcBatch('本次导入数据包',template,model||'全部模型',created.map(item=>item.id));if(currentPage==='assets')renderAssetRows();if(batch)message+=` · 证据型质检通过率 ${batch.passRate}%，${batch.issueCount} 个问题`}
    await syncServerState();showToast(message);
  }
  function assetModelOptions(selected,assetType){const compatible=getModels().filter(item=>!assetType||item.type===assetType);return ['[option value="未关联"]未关联[/option]',...compatible.map(item=>`[option value="${escapeHtml(item.id)}"${item.id===selected?' selected':''}]${escapeHtml(item.id)} · ${escapeHtml(item.type)}[/option]`)].join('')}
  function openModelPicker(assetId){
    const asset=getAssets().find(item=>item.id===assetId);if(!asset)return;
    const box=document.getElementById('modelPicker');
    box.innerHTML=m(`[div class="search-box" style="width:min(520px,calc(100vw - 30px))"]
      [div class="popover-head"][span]关联模型 · ${escapeHtml(asset.name)}[/span][button class="close" id="modelPickerClose"][i data-lucide="x"][/i][/button][/div]
      [div style="padding:17px"][div class="field"][label]模型编号[/label][input class="input" style="width:100%" id="modelPickerSelect" list="modelPickerSuggestions" value="${escapeHtml(asset.model==='未关联'?'':asset.model||'')}" placeholder="输入实际模型编号" /][datalist id="modelPickerSuggestions"]${getModels().map(item=>`[option value="${escapeHtml(item.id)}"]`).join('')}[/datalist][/div]
      [div class="panel-sub"]只记录资产与模型编号的关联，不表示模型已经接入训练系统。[/div][/div]
      [div class="modal-foot"][button class="btn" id="modelPickerCancel"]取消[/button][button class="btn primary" id="modelPickerSave"]保存关联[/button][/div][/div]`);
    box.classList.add('show');lucide.createIcons();
    document.getElementById('modelPickerClose').onclick=()=>box.classList.remove('show');
    document.getElementById('modelPickerCancel').onclick=()=>box.classList.remove('show');
    document.getElementById('modelPickerSave').onclick=async()=>{
      const value=document.getElementById('modelPickerSelect').value.trim()||'未关联';
      const save=document.getElementById('modelPickerSave');save.disabled=true;
      const updated={...asset,model:value},saved=await apiPost('/api/assets',updated);if(!saved){save.disabled=false;showToast('模型关联写入服务端失败');return}
      saveAssets(getAssets().map(item=>item.id===assetId?{...item,...saved.asset}:item));
      addAudit('调整模型关联',asset.name,`关联模型：${value}`);box.classList.remove('show');
      if(currentPage==='assets')renderAssetRows();if(currentPage==='models')showPage('models');
      showToast(`${asset.name} 已关联 ${value}`);
    };
  }
  function qcScoreAnalytics(){
    const batches=extRead('embodiedQcBatches'),latest=new Map();for(const batch of batches){for(const item of batch.results||[]){const key=item.assetId||item.name;if(key&&!latest.has(key))latest.set(key,item)}}const results=[...latest.values()],scores=results.map(item=>Number(item.score)).filter(Number.isFinite).sort((left,right)=>left-right),assets=getAssets(),duration=batches.map(batch=>Number(batch.duration)).filter(Number.isFinite);const percentile=(values,ratio)=>values.length?values[Math.min(values.length-1,Math.floor((values.length-1)*ratio))]:null;const buckets=[{label:'90–100',min:90,max:101,tone:'good'},{label:'80–90',min:80,max:90,tone:'blue'},{label:'70–80',min:70,max:80,tone:'warn'},{label:'<70',min:-Infinity,max:70,tone:'bad'}].map(bucket=>({...bucket,count:scores.filter(score=>score>=bucket.min&&score<bucket.max).length})),maximum=Math.max(1,...buckets.map(bucket=>bucket.count));return {scored:scores.length,total:assets.length,coverage:assets.length?scores.length/assets.length*100:0,mean:scores.length?scores.reduce((sum,value)=>sum+value,0)/scores.length:null,p50:percentile(scores,.5),highRate:scores.length?scores.filter(score=>score>=90).length/scores.length*100:null,durationP95:duration.length?percentile([...duration].sort((left,right)=>left-right),.95):null,buckets,maximum};
  }
  function qcPageTemplate(){
    const batches=extRead('embodiedQcBatches'),assets=getAssets(),settings=getQualitySettings(),openIssues=extRead('embodiedIssues',[]).filter(item=>item.status!=='已关闭').length;
    const pending=assets.filter(asset=>['待质检','待深检','待补传'].includes(asset.status)||!asset.lastQcAt).length;
    const lastBatch=batches[0],analytics=qcScoreAnalytics();
    return m(`
      [div class="ext-kpis"]
        [div class="ext-kpi"][span]待质检资产[/span][b]${pending}[/b][small]共 ${assets.length} 个资产[/small][/div]
        [div class="ext-kpi"][span]质检批次[/span][b]${batches.length}[/b][small]保留最近 50 次记录[/small][/div]
        [div class="ext-kpi"][span]最近通过率[/span][b]${lastBatch?lastBatch.passRate+'%':'--'}[/b][small]${lastBatch?escapeHtml(lastBatch.template):'尚未执行质检'}[/small][/div]
        [div class="ext-kpi"][span]未关闭问题[/span][b]${openIssues}[/b][small]当前问题中心实时数量[/small][/div]
      [/div]
      [section class="panel"]
        [div class="panel-head"][div][div class="panel-title"]发起质量检测[/div][div class="panel-sub"]选择检测范围、规则模板与模型范围后执行，支持 UMI、EGO、遥操三类数据[/div][/div][/div]
        [div class="ext-toolbar"]
          [select class="filter-select" id="qcScope"][option]待质检数据[/option][option]全部数据[/option][option]UMI 数据[/option][option]EGO 数据[/option][option]遥操 数据[/option][option]未关联模型的数据[/option][/select]
          [select class="filter-select" id="qcTemplate"]${QC_TEMPLATES.map(name=>`[option${name==='标准质检'?' selected':''}]${name}[/option]`).join('')}[/select]
          [select class="filter-select" id="qcModel"][option value="全部模型"]全部模型[/option]${getModels().map(item=>`[option value="${escapeHtml(item.id)}"]${escapeHtml(item.id)}[/option]`).join('')}[/select]
          [span class="spacer"][/span]
          [button class="btn" id="qcExportIssues"][i data-lucide="file-warning"][/i]导出问题明细[/button]
          [button class="btn primary" id="qcRunBtn"][i data-lucide="play-circle"][/i]开始质检[/button]
        [/div]
        [div class="panel-sub" style="padding:0 18px 14px"]快速质检阈值 ${settings.thresholds?.['快速质检']??85} 分 · 标准质检阈值 ${settings.thresholds?.['标准质检']??90} 分 · 全量质检阈值 ${settings.thresholds?.['全量质检']??93} 分 · 当前规则由服务端执行并留存快照[/div]
      [/section]
      [section class="panel qc-score-panel" style="margin-top:17px"]
        [div class="panel-head"][div][div class="panel-title"]质量分数分布[/div][div class="panel-sub"]按每个资产最新一次质检结果统计，避免重复批次放大样本[/div][/div][/div]
        [div class="qc-score-summary"]
          [div][span]评分覆盖率[/span][b]${analytics.coverage.toFixed(1)}%[/b][small]${analytics.scored}/${analytics.total} 个资产[/small][/div]
          [div][span]平均分 / P50[/span][b]${analytics.mean==null?'--':analytics.mean.toFixed(2)} / ${analytics.p50==null?'--':analytics.p50.toFixed(2)}[/b][small]最新有效评分[/small][/div]
          [div][span]≥90 占比[/span][b]${analytics.highRate==null?'--':analytics.highRate.toFixed(1)+'%'}[/b][small]高分资产比例[/small][/div]
          [div][span]批次耗时 P95[/span][b]${analytics.durationP95==null?'--':analytics.durationP95.toFixed(1)+'s'}[/b][small]保留批次执行时长[/small][/div]
        [/div]
        [div class="qc-score-buckets"]${analytics.buckets.map(bucket=>m(`[div class="qc-score-bucket"][div][b]${bucket.label}[/b][span]${bucket.count} 条</span][/div][div class="qc-score-bar ${bucket.tone}"][i style="width:${bucket.count/analytics.maximum*100}%"][/i][/div]`)).join('')}[/div]
      [/section]
      [section class="panel" style="margin-top:17px"]
        [div class="panel-head"][div][div class="panel-title"]质检批次记录[/div][div class="panel-sub"]每次检测生成一条批次，可查看报告、重跑或导出[/div][/div][/div]
        [div class="table-scroll"][table class="module-table"][thead][tr][th]批次号[/th][th]检测范围[/th][th]规则模板[/th][th]模型范围[/th][th]对象数[/th][th]通过率[/th][th]问题数[/th][th]耗时[/th][th]状态[/th][th]操作[/th][/tr][/thead]
        [tbody]${batches.length?batches.map(qcBatchRow).join(''):m('[tr][td colspan="10"][div class="empty-inline"]尚未执行质检，选择一个范围后点击「开始质检」[/div][/td][/tr]')}[/tbody][/table][/div]
      [/section]`);
  }
  function qcBatchRow(batch){
    return `[tr][td][b]${escapeHtml(batch.id)}[/b][br][small style="color:#96a2b6"]${escapeHtml(batch.createdAt)}[/small][/td][td]${escapeHtml(batch.scope)}[/td][td]${escapeHtml(batch.template)}[/td][td]${escapeHtml(batch.model)}[/td][td]${batch.total}[/td][td][span class="quality-score ${scoreClass(batch.passRate)}"]${batch.passRate}%[/span][/td][td]${batch.issueCount}[/td][td]${batch.duration} 秒[/td][td]${statusBadge(batch.status)}[/td][td][div class="row-actions"][button class="btn" data-qc-report="${batch.id}"]报告[/button][button class="btn" data-qc-rerun="${batch.id}"]重跑[/button][/div][/td][/tr]`;
  }
  function bindQcPage(){
    const runButton=document.getElementById('qcRunBtn');
    if(runButton)runButton.onclick=async()=>{
      runButton.disabled=true;runButton.textContent='正在质检…';
      try{const batch=await createQcBatch(document.getElementById('qcScope').value,document.getElementById('qcTemplate').value,document.getElementById('qcModel').value);if(!batch){showToast('所选范围没有可检测的数据');return}moduleTemplates.qc=qcPageTemplate();showPage('qc');showToast(`证据型质检完成：${batch.total} 个对象，通过率 ${batch.passRate}%，发现 ${batch.issueCount} 个问题`)}catch(error){showToast(error.message)}finally{runButton.disabled=false}
    };
    const exportButton=document.getElementById('qcExportIssues');
    if(exportButton)exportButton.onclick=()=>{
      const rows=extRead('embodiedQcBatches').flatMap(batch=>batch.results.flatMap(item=>item.issues.map(issue=>({批次:batch.id,数据资产:item.name,数据类型:item.type,关联模型:item.model,检测项:issue.metric,等级:issue.level,问题描述:issue.detail,质量分:item.score,状态:item.status}))));
      if(!rows.length){showToast('当前没有质检问题记录');return}downloadCsv('qc-issues.csv',rows);
    };
    document.querySelectorAll('[data-qc-report]').forEach(button=>button.onclick=()=>openQcReport(button.dataset.qcReport));
    document.querySelectorAll('[data-qc-rerun]').forEach(button=>button.onclick=async()=>{
      const batch=extRead('embodiedQcBatches').find(item=>item.id===button.dataset.qcRerun);if(!batch)return;
      const next=await createQcBatch(batch.scope,batch.template,batch.model,batch.targetIds);
      if(!next){showToast('该范围当前没有可检测的数据');return}
      moduleTemplates.qc=qcPageTemplate();showPage('qc');showToast(`批次 ${next.id} 重跑完成，通过率 ${next.passRate}%`);
    });
  }
  function openQcReport(batchId){
    const batch=extRead('embodiedQcBatches').find(item=>item.id===batchId);if(!batch)return;
    const box=document.getElementById('qcReport');
    box.innerHTML=m(`[div class="search-box" style="width:min(900px,calc(100vw - 30px))"]
      [div class="popover-head"][span]质检报告 · ${escapeHtml(batch.id)}[/span][button class="close" id="qcReportClose"][i data-lucide="x"][/i][/button][/div]
      [div style="padding:17px;max-height:74vh;overflow:auto"]
        [div class="detail-grid"]
          [div class="detail-card"][span]检测范围[/span][b]${escapeHtml(batch.scope)}[/b][/div]
          [div class="detail-card"][span]规则模板[/span][b]${escapeHtml(batch.template)}[/b][/div]
          [div class="detail-card"][span]通过率[/span][b]${batch.passRate}%[/b][/div]
          [div class="detail-card"][span]问题总数[/span][b]${batch.issueCount}[/b][/div]
          [div class="detail-card"][span]模型范围[/span][b]${escapeHtml(batch.model)}[/b][/div]
          [div class="detail-card"][span]执行人 / 时间[/span][b]${escapeHtml(batch.operator)} · ${escapeHtml(batch.createdAt)}[/b][/div]
        [/div]
        [div class="table-scroll"][table class="module-table"][thead][tr][th]数据资产[/th][th]类型[/th][th]关联模型[/th][th]质量分[/th][th]同步[/th][th]完整[/th][th]动作[/th][th]传感器[/th][th]问题[/th][th]结论[/th][/tr][/thead][tbody]
        ${batch.results.map(item=>`[tr][td][b]${escapeHtml(item.name)}[/b][br][small]${escapeHtml((item.evidence||[]).join(' · '))}[/small][/td][td]${typeBadge(item.type)}[/td][td]${escapeHtml(item.model)}[/td][td][span class="quality-score ${scoreClass(item.score||0)}"]${item.score??'--'}[/span][/td][td]${item.detail.sync==null?'--':item.detail.sync+'%'}[/td][td]${item.detail.complete==null?'--':item.detail.complete+'%'}[/td][td]${item.detail.action==null?'--':item.detail.action+'%'}[/td][td]${item.detail.sensor==null?'--':item.detail.sensor+'%'}[/td][td]${item.issues.length?escapeHtml(item.issues.map(issue=>issue.metric).join('、')):'—'}[/td][td]${statusBadge(item.status)}[/td][/tr]`).join('')}
        [/tbody][/table][/div]
      [/div]
      [div class="modal-foot"][button class="btn" id="qcReportExport"][i data-lucide="download"][/i]导出报告[/button][button class="btn primary" id="qcReportOk"]关闭[/button][/div][/div]`);
    box.classList.add('show');lucide.createIcons();
    document.getElementById('qcReportClose').onclick=()=>box.classList.remove('show');
    document.getElementById('qcReportOk').onclick=()=>box.classList.remove('show');
    document.getElementById('qcReportExport').onclick=()=>downloadJson(`${batch.id}-report.json`,batch);
  }
  function modelsTemplate(){
    const models=getModels(),assets=getAssets();
    return m(`
      [div class="ext-kpis"]
        [div class="ext-kpi"][span]已登记模型[/span][b]${models.length}[/b][small]策略模型清单[/small][/div]
        [div class="ext-kpi"][span]已关联资产[/span][b]${assets.filter(asset=>asset.model&&asset.model!=='未关联').length}[/b][small]共 ${assets.length} 个资产[/small][/div]
        [div class="ext-kpi"][span]未关联资产[/span][b]${assets.filter(asset=>!asset.model||asset.model==='未关联').length}[/b][small]需要在导入或此处补充关联[/small][/div]
        [div class="ext-kpi"][span]线上模型[/span][b]${models.filter(model=>model.status==='已上线').length}[/b][small]可用于训练与回流[/small][/div]
      [/div]
      [section class="panel"]
        [div class="panel-head"][div][div class="panel-title"]策略模型清单[/div][div class="panel-sub"]登记模型并维护其关联的数据集与数据资产[/div][/div][button class="btn primary" id="modelAddBtn"][i data-lucide="plus"][/i]登记模型[/button][/div]
        [div class="table-scroll"][table class="module-table"][thead][tr][th]模型编号[/th][th]策略类型[/th][th]数据类型[/th][th]关联数据集[/th][th]关联数据资产[/th][th]评测指标[/th][th]状态[/th][th]操作[/th][/tr][/thead]
        [tbody]${models.map(model=>modelRow(model,assets)).join('')}[/tbody][/table][/div]
      [/section]
      [section class="panel" style="margin-top:17px"]
        [div class="panel-head"][div][div class="panel-title"]数据与模型关联明细[/div][div class="panel-sub"]修改后立即生效，并写入审计日志[/div][/div][/div]
        [div class="table-scroll"][table class="module-table"][thead][tr][th]数据资产[/th][th]类型[/th][th]采集场景[/th][th]质量评分[/th][th]关联模型[/th][/tr][/thead]
        [tbody]${assets.length?assets.map(asset=>associationRow(asset)).join(''):m('[tr][td colspan="5"][div class="empty-inline"]暂无数据资产[/div][/td][/tr]')}[/tbody][/table][/div]
      [/section]`);
  }
  function modelRow(model,assets){
    const linked=assets.filter(asset=>asset.model===model.id);
    const ratio=assets.length?Math.round(linked.length/Math.max(1,assets.length)*100):0;
    return `[tr][td][b]${escapeHtml(model.id)}[/b][/td][td]${escapeHtml(model.policy)}[/td][td]${typeBadge(model.type)}[/td][td]${escapeHtml(model.dataset)}[/td][td]${linked.length} 个资产[div class="mini-progress" style="margin-top:6px"][i style="width:${ratio}%"] [/i][/div][/td][td]${escapeHtml(model.metric)}[/td][td]${statusBadge(model.status)}[/td][td][button class="btn" data-model-focus="${escapeHtml(model.id)}"]查看数据[/button][/td][/tr]`;
  }
  function associationRow(asset){
    return `[tr][td][b]${escapeHtml(asset.name)}[/b][/td][td]${typeBadge(asset.type)}[/td][td]${escapeHtml(asset.scene)}[/td][td]${asset.score?`[span class="quality-score ${scoreClass(asset.score)}"]${asset.score.toFixed(1)}[/span]`:'--'}[/td][td][select class="filter-select asset-model-select" data-asset-id="${escapeHtml(asset.id)}"]${assetModelOptions(asset.model,asset.type)}[/select][/td][/tr]`;
  }
  function bindModelsPage(){
    document.querySelectorAll('.asset-model-select').forEach(select=>select.onchange=async()=>{
      const asset=getAssets().find(item=>item.id===select.dataset.assetId);if(!asset)return;
      const updated={...asset,model:select.value};select.disabled=true;
      const saved=await apiPost('/api/assets',updated);if(!saved){select.disabled=false;showToast('模型关联写入服务端失败');return}
      saveAssets(getAssets().map(item=>item.id===asset.id?{...item,...saved.asset}:item));
      addAudit('调整模型关联',asset.name,`关联模型：${select.value}`);showPage('models');showToast(`${asset.name} 已关联 ${select.value}`);
    });
    document.querySelectorAll('[data-model-focus]').forEach(button=>button.onclick=()=>{
      const model=button.dataset.modelFocus;
      const assets=getAssets().filter(asset=>asset.model===model);
      if(!assets.length){showToast(`${model} 暂未关联数据资产`);return}
      downloadCsv(`${model}-assets.csv`,assets.map(asset=>({数据资产:asset.name,类型:asset.type,场景:asset.scene,规模:asset.records,质量评分:asset.score||''})));
    });
    const addButton=document.getElementById('modelAddBtn');
    if(addButton)addButton.onclick=()=>{
      const box=document.getElementById('modelPicker');
      box.innerHTML=m(`[div class="search-box" style="width:min(520px,calc(100vw - 30px))"]
        [div class="popover-head"][span]登记策略模型[/span][button class="close" id="modelPickerClose"][i data-lucide="x"][/i][/button][/div]
        [div style="padding:17px"]
          [div class="field"][label]模型编号[/label][input id="newModelId" placeholder="例如：ACT-HM-040" /][/div]
          [div class="field"][label]策略类型[/label][select id="newModelPolicy"][option]ACT[/option][option]Diffusion Policy[/option][option]SmolVLA[/option][option]GR00T N1[/option][/select][/div]
          [div class="field"][label]数据类型[/label][select id="newModelType"][option]UMI[/option][option]EGO[/option][option]遥操[/option][/select][/div]
          [div class="field"][label]关联数据集[/label][input id="newModelDataset" placeholder="例如：Household-Manipulation v3.2.1" /][/div]
        [/div]
        [div class="modal-foot"][button class="btn" id="modelPickerCancel"]取消[/button][button class="btn primary" id="newModelSave"]保存[/button][/div][/div]`);
      box.classList.add('show');lucide.createIcons();
      document.getElementById('modelPickerClose').onclick=()=>box.classList.remove('show');
      document.getElementById('modelPickerCancel').onclick=()=>box.classList.remove('show');
      document.getElementById('newModelSave').onclick=()=>{
        const id=document.getElementById('newModelId').value.trim();
        if(!id){showToast('请填写模型编号');return}
        if(getModels().some(model=>model.id===id)){showToast('该模型编号已存在');return}
        const models=[...getModels(),{id,policy:document.getElementById('newModelPolicy').value,type:document.getElementById('newModelType').value,dataset:document.getElementById('newModelDataset').value.trim()||'未关联数据集',datasetCount:0,status:'评测中',metric:'待评测',updated:nowLabel()}];
        extWrite('embodiedModels',models);addAudit('登记策略模型',id,'已加入模型清单');box.classList.remove('show');showPage('models');showToast(`模型 ${id} 已登记`);
      };
    };
  }
  function getQualityRules(){return extRead('embodiedQualityRules',[])}
  function getQualitySettings(){return extRead('embodiedQualitySettings',{thresholds:{'快速质检':85,'标准质检':90,'全量质检':93,'仅同步检测':90},video:{minWidth:640,minHeight:480},issueWeights:{high:35,medium:8}})}
  function updateRulesOverview(){
    const rules=getQualityRules(),enabled=rules.filter(rule=>rule.enabled!==false),last=extRead('embodiedQcBatches',[])[0],box=document.getElementById('overviewRuleList');
    const count=document.getElementById('ruleNavCount');if(count)count.textContent=enabled.length;if(!box)return;
    box.innerHTML=enabled.length?enabled.slice(0,4).map(rule=>m(`[div class="rule"][div class="rule-icon ${last?.ruleSnapshot?.includes(rule.id)?'ok':'running'}"][i data-lucide="${last?.ruleSnapshot?.includes(rule.id)?'check':'clock-3'}"][/i][/div][div class="rule-main"][b]${escapeHtml(rule.name)}[/b][span]${last?.ruleSnapshot?.includes(rule.id)?`已参与批次 ${escapeHtml(last.id)}`:'等待下次质检执行'}[/span][/div][span class="rule-time"]${escapeHtml(rule.scope)}[/span][/div]`)).join(''):m('[div class="empty-inline"]当前没有启用的质量规则[/div]');lucide.createIcons();
  }
  function qualityRulesTemplate(){
    const rules=getQualityRules(),settings=getQualitySettings(),batches=extRead('embodiedQcBatches',[]),last=batches[0],openIssues=extRead('embodiedIssues',[]).filter(item=>item.status!=='已关闭').length,enabled=rules.filter(rule=>rule.enabled!==false).length,engine=extRead('embodiedEngineCapabilities',{}),operators=engine.operators||[],stages=engine.workflowStages||[];
    return m(`
      [div class="ext-kpis"]
        [div class="ext-kpi"][span]启用规则[/span][b]${enabled}[/b][small]共 ${rules.length} 条服务端规则[/small][/div]
        [div class="ext-kpi"][span]质检批次[/span][b]${batches.length}[/b][small]最近 100 次留痕[/small][/div]
        [div class="ext-kpi"][span]最近通过率[/span][b]${last?last.passRate+'%':'--'}[/b][small]${last?escapeHtml(last.id):'尚未执行'}[/small][/div]
        [div class="ext-kpi"][span]未关闭问题[/span][b]${openIssues}[/b][small]由启用规则生成[/small][/div]
      [/div]
      [section class="panel"]
        [div class="panel-head"][div][div class="panel-title"]质量门禁参数[/div][div class="panel-sub"]修改后写入服务端，从下一次质检开始生效[/div][/div][button class="btn" id="qualitySettingsSave"][i data-lucide="save"][/i]保存门禁[/button][/div]
        [div class="quality-settings"]
          [div class="field"][label]快速质检最低分[/label][input id="thresholdFast" type="number" min="0" max="100" value="${settings.thresholds?.['快速质检']??85}" /][/div]
          [div class="field"][label]标准质检最低分[/label][input id="thresholdStandard" type="number" min="0" max="100" value="${settings.thresholds?.['标准质检']??90}" /][/div]
          [div class="field"][label]全量质检最低分[/label][input id="thresholdFull" type="number" min="0" max="100" value="${settings.thresholds?.['全量质检']??93}" /][/div]
          [div class="field"][label]视频最低宽度[/label][input id="videoMinWidth" type="number" min="1" value="${settings.video?.minWidth??640}" /][/div]
          [div class="field"][label]视频最低高度[/label][input id="videoMinHeight" type="number" min="1" value="${settings.video?.minHeight??480}" /][/div]
          [div class="field"][label]物理质检档位[/label][select id="physicsProfile"]${[['strict','严格'],['balanced','平衡（默认）'],['relaxed','宽松']].map(([v,l])=>`<option value="${v}"${(settings.physics?.profile||'balanced')===v?' selected':''}>${l}</option>`).join('')}[/select][/div]
          [div class="field"][label]机器人机型预设[/label][select id="physicsRobotProfile"]${[['auto','自动（零配置统计推断）'],['marvin','MARVIN 双臂（16 轴）'],['rm75','RM75 双臂（16 轴）'],['r1pro','R1 Pro（20 轴）'],['acone','ACONE 双臂（14 轴）'],['telebotw','TeleBot-W（22 轴）'],['so101','SO-100 / SO-101（6 轴 deg）'],['aloha_vx300s','ALOHA ViperX-300S（14 轴 rad）'],['piper','AgileX Piper（7 轴 rad）'],['franka_panda','Franka Panda（7+1 轴 rad）']].map(([v,l])=>`<option value="${v}"${(settings.physics?.robotProfile||'auto')===v?' selected':''}>${l}</option>`).join('')}[/select][/div]
          [div class="field"][label]视觉质检档位[/label][select id="visualProfile"]${[['strict','严格'],['balanced','平衡（默认）'],['relaxed','宽松']].map(([v,l])=>`<option value="${v}"${(settings.visual?.profile||'balanced')===v?' selected':''}>${l}</option>`).join('')}[/select][/div]
          [div class="field"][label]相邻帧硬跳变上限（0 关闭）[/label][input id="physicsMaxStepDelta" type="number" min="0" step="0.1" value="${settings.physics?.maxStepDelta??0}" /][/div]
        [/div]
        [div class="custom-rules-divider"][div][b]零代码声明式自定义厂规（纯 JSON，不执行外部脚本）[/b][br][small]适用于产线/客户验收标准，与物理与视觉质检统一生效[/small][/div][label class="refinery-check"][input type="checkbox" id="customRulesEnabled"${settings.customRules?.enabled?' checked':''} /]启用自定义厂规[/label][/div]
        [div class="quality-settings"]
          [div class="field"][label]最短时长（秒，留空不限）[/label][input id="customMinDurationS" type="number" min="0" step="0.1" value="${settings.customRules?.minDurationS??''}" /][/div]
          [div class="field"][label]最长时长（秒，留空不限）[/label][input id="customMaxDurationS" type="number" min="0" step="0.1" value="${settings.customRules?.maxDurationS??''}" /][/div]
          [div class="field"][label]最少帧数（留空不限）[/label][input id="customMinFrames" type="number" min="0" value="${settings.customRules?.minFrames??''}" /][/div]
          [div class="field"][label]最多帧数（留空不限）[/label][input id="customMaxFrames" type="number" min="0" value="${settings.customRules?.maxFrames??''}" /][/div]
          [div class="field"][label]必含相机（逗号分隔）[/label][input id="customRequiredCameras" placeholder="例如：camera_0, camera_1 或 up, wrist" value="${escapeHtml((settings.customRules?.requiredCameras||[]).join(', '))}" /][/div]
        [/div]
        [div style="padding:0 18px 16px"][label style="display:block;font-size:10px;color:var(--muted);margin-bottom:5px"]通道数值上下限（每行一条：通道名或#索引:下限:上限:state|action|both，例如 shoulder_lift:-90:90:both）[/label][textarea class="custom-rules-textarea" id="customChannelBounds" placeholder="例如：&#10;shoulder_lift:-90:90:both&#10;#0:-3.14:3.14:state"]${escapeHtml((settings.customRules?.channelBounds||[]).map(item=>`${item.channel}:${item.min??''}:${item.max??''}:${item.target||'both'}`).join('\n'))}[/textarea][/div]
        [div class="custom-rules-divider"][div][b]NAS 挂载与 TB 级大库加速[/b][br][small]适用于多核服务器挂载 SMB/NFS 大目录；也可通过环境变量 DELIVERY_DIR / QC_JOBS / QC_CACHE_LIMIT_GB 做冷热分层[/small][/div][/div]
        [div class="quality-settings"]
          [div class="field"][label]服务端目录默认索引方式[/label][select id="nasDefaultIndexMode"]${[['strict','严格全量 SHA-256（导入时校验）'],['fast','快速元数据索引（NAS/TB 级秒级入库）']].map(([v,l])=>`<option value="${v}"${(settings.nas?.defaultIndexMode||'strict')===v?' selected':''}>${l}</option>`).join('')}[/select][/div]
          [div class="field"][label]单次目录扫描文件上限[/label][input id="nasMaxScanFiles" type="number" min="1000" max="5000000" step="10000" value="${settings.nas?.maxScanFiles??250000}" /][/div]
          [div class="field"][label]批次诊断每 Episode 抽帧上限（0=全帧）[/label][input id="nasDiagnosticsMaxFrames" type="number" min="0" max="10000" step="16" value="${settings.nas?.diagnosticsMaxFramesPerEpisode??96}" /][/div]
        [/div]
        [div style="padding:0 18px 16px;display:flex;flex-wrap:wrap;gap:18px"][label class="refinery-check"][input type="checkbox" id="nasFastCache"${settings.nas?.fastCache?' checked':''} /]启用热缓存元数据快路径（NAS 复检 0 字节重读）[/label][label class="refinery-check"][input type="checkbox" id="nasAutoPreview"${settings.nas?.autoPreviewAfterQc!==false?' checked':''} /]质检通过后自动生成多视角预览（TB 级建议关闭，改为按需预览）[/label][/div]
      [/section]
      [section class="panel engine-panel" style="margin-top:17px"]
        [div class="panel-head"][div][div class="panel-title"]处理算子与八阶段流程[/div][div class="panel-sub"]参考 Embodied Data 的算子化设计；状态来自当前服务端，不展示未接入的能力</div][/div][span class="engine-version"]${engine.engine?escapeHtml(engine.engine)+' · v'+escapeHtml(engine.version||'1.0'):'等待服务端能力清单'}[/span][/div]
        [div class="engine-grid"]${operators.length?operators.map(operator=>{const available=operator.status==='available',optional=operator.status==='optional';return `[div class="engine-card"][div class="engine-card-head"][b]${escapeHtml(operator.name)}[/b][span class="engine-status ${available?'available':optional?'optional':'unavailable'}"]${available?'可用':optional?'可选插件':'不可用'}[/span][/div][small]${escapeHtml(operator.stage||'')} · ${escapeHtml(operator.mode==='server'?'服务端':'外部插件')}[/small][p]${escapeHtml(operator.description||'')}[/p][div class="engine-availability"]${escapeHtml(operator.availability||'')}[/div][/div]`}).join(''):m('[div class="empty-inline"]尚未读取服务端能力清单，请刷新页面[/div]')}</div>
        [div class="engine-stage-list"]${stages.length?stages.map((stage,index)=>`[div class="engine-stage"][span]${index+1}[/span][div][b]${escapeHtml(stage.name||stage.id)}[/b][small]${escapeHtml(stage.description||'')}[/small][/div][/div>`).join(''):m('[div class="empty-inline"]尚未读取流程阶段[/div]')}</div>
        [div class="engine-evidence-note"][i data-lucide="shield-check"][/i]${escapeHtml(engine.evidencePolicy||'所有质检和交付结果必须有服务端证据，未满足门禁时不生成可交付结果。')}[/div]
      [/section]
      [section class="panel" style="margin-top:17px"]
        [div class="panel-head"][div][div class="panel-title"]服务端质量规则库[/div][div class="panel-sub"]系统必需规则不可停用；其他规则可配置并在质检批次中留存快照[/div][/div][div class="row-actions"][button class="btn" id="qualityRuleAdd"][i data-lucide="plus"][/i]新建规则[/button][button class="btn primary" id="qualityRunNow"][i data-lucide="play-circle"][/i]立即运行[/button][/div][/div]
        [div class="table-scroll"][table class="module-table"][thead][tr][th]规则名称[/th][th]适用类型[/th][th]类别[/th][th]阈值 / 条件[/th][th]等级[/th][th]最近执行[/th][th]状态[/th][/tr][/thead][tbody]
          ${rules.length?rules.map(rule=>`[tr][td][b]${escapeHtml(rule.name)}[/b][br][small]${escapeHtml(rule.id)}${rule.system?' · 系统规则':' · 自定义规则'}[/small][/td][td]${rule.scope==='全部'?m('[span class="tag"]全部[/span]'):typeBadge(rule.scope)}[/td][td]${escapeHtml(rule.category)}[/td][td]${escapeHtml(rule.threshold)}[/td][td][span class="status ${rule.severity==='高'?'high':'medium'}"]${escapeHtml(rule.severity)}[/span][/td][td]${last?.ruleSnapshot?.includes(rule.id)?escapeHtml(last.createdAt):'未执行'}[/td][td][button class="switch ${rule.enabled!==false?'on':''}" data-rule-toggle="${escapeHtml(rule.id)}" title="${rule.locked?'系统必需规则不可停用':'启用或停用规则'}" ${rule.locked?'disabled':''}][/button][/td][/tr]`).join(''):m('[tr][td colspan="7"][div class="empty-inline"]服务端尚未配置质量规则[/div][/td][/tr]')}
        [/tbody][/table][/div]
      [/section]`);
  }
  function openQualityRuleEditor(){
    const box=document.getElementById('modelPicker');
    box.innerHTML=m(`[div class="search-box" style="width:min(580px,calc(100vw - 30px))"]
      [div class="popover-head"][span]新建可执行质量规则[/span][button class="close" id="qualityRuleClose"][i data-lucide="x"][/i][/button][/div]
      [div style="padding:17px"]
        [div class="field"][label]规则名称[/label][input id="qualityRuleName" placeholder="例如：遥操文件名包含工位编号" /][/div]
        [div class="form-row"][div class="field"][label]适用数据类型[/label][select id="qualityRuleScope"][option]全部[/option][option]UMI[/option][option]EGO[/option][option]遥操[/option][/select][/div][div class="field"][label]问题等级[/label][select id="qualityRuleSeverity"][option]中[/option][option]高[/option][/select][/div][/div]
        [div class="field"][label]检测方式[/label][select id="qualityRuleCode"][option value="filename_contains"]文件名必须包含[/option][option value="metadata_required"]必填元数据字段[/option][option value="max_file_size_mb"]文件大小上限（MB）[/option][option value="min_file_size_kb"]文件大小下限（KB）[/option][/select][/div]
        [div class="field"][label]条件值[/label][input id="qualityRuleValue" placeholder="关键字、字段名或数值" /][/div]
      [/div]
      [div class="modal-foot"][button class="btn" id="qualityRuleCancel"]取消[/button][button class="btn primary" id="qualityRuleSave"][i data-lucide="save"][/i]保存规则[/button][/div]
    [/div]`);box.classList.add('show');lucide.createIcons();
    const close=()=>box.classList.remove('show');document.getElementById('qualityRuleClose').onclick=close;document.getElementById('qualityRuleCancel').onclick=close;
    document.getElementById('qualityRuleSave').onclick=async()=>{const name=document.getElementById('qualityRuleName').value.trim(),code=document.getElementById('qualityRuleCode').value,value=document.getElementById('qualityRuleValue').value.trim();if(!name||!value){showToast('请填写规则名称和条件值');return}const labels={filename_contains:`文件名包含 ${value}`,metadata_required:`必填字段 ${value}`,max_file_size_mb:`≤ ${value} MB`,min_file_size_kb:`≥ ${value} KB`},button=document.getElementById('qualityRuleSave');button.disabled=true;try{const response=await fetch('/api/rules/upsert',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,code,value,threshold:labels[code],scope:document.getElementById('qualityRuleScope').value,severity:document.getElementById('qualityRuleSeverity').value,user:'林晓雯'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'规则保存失败');extWrite('embodiedQualityRules',data.rules);close();moduleTemplates.quality=qualityRulesTemplate();showPage('quality');updateRulesOverview();showToast('质量规则已保存，请运行质检验证')}catch(error){showToast(error.message)}finally{button.disabled=false}};
  }
  function bindQualityPage(){
    document.querySelectorAll('[data-rule-toggle]').forEach(button=>button.onclick=async()=>{button.disabled=true;const enabled=!button.classList.contains('on');try{const response=await fetch('/api/rules/toggle',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:button.dataset.ruleToggle,enabled,user:'林晓雯'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'规则状态更新失败');extWrite('embodiedQualityRules',data.rules);moduleTemplates.quality=qualityRulesTemplate();showPage('quality');updateRulesOverview();showToast(`规则已${enabled?'启用':'停用'}，请重新运行质检`)}catch(error){button.disabled=false;showToast(error.message)}});
    document.getElementById('qualityRuleAdd').onclick=openQualityRuleEditor;
    document.getElementById('qualitySettingsSave').onclick=async()=>{const button=document.getElementById('qualitySettingsSave'),settings=getQualitySettings();button.disabled=true;const optNum=id=>{const raw=document.getElementById(id)?.value?.trim()??'';if(raw==='')return null;const n=Number(raw);return Number.isFinite(n)?n:null};const reqCams=(document.getElementById('customRequiredCameras')?.value||'').split(/[,，]/).map(s=>s.trim()).filter(Boolean);const bounds=(document.getElementById('customChannelBounds')?.value||'').split(/\r?\n/).map(line=>line.trim()).filter(Boolean).map(line=>{const [channel='',lo='',hi='',target='both']=line.split(':');const min=lo===''?null:Number(lo),max=hi===''?null:Number(hi);return channel&&(Number.isFinite(min)||Number.isFinite(max))?{channel:channel.trim(),min:Number.isFinite(min)?min:null,max:Number.isFinite(max)?max:null,target:['state','action','both'].includes(target.trim())?target.trim():'both'}:null}).filter(Boolean);const payload={settings:{thresholds:{...settings.thresholds,'快速质检':Number(document.getElementById('thresholdFast').value),'标准质检':Number(document.getElementById('thresholdStandard').value),'全量质检':Number(document.getElementById('thresholdFull').value)},video:{...settings.video,minWidth:Number(document.getElementById('videoMinWidth').value),minHeight:Number(document.getElementById('videoMinHeight').value)},physics:{...(settings.physics||{}),profile:document.getElementById('physicsProfile')?.value||'balanced',robotProfile:document.getElementById('physicsRobotProfile')?.value||'auto',maxStepDelta:Number(document.getElementById('physicsMaxStepDelta')?.value||0)},visual:{...(settings.visual||{}),profile:document.getElementById('visualProfile')?.value||'balanced'},customRules:{enabled:Boolean(document.getElementById('customRulesEnabled')?.checked),minDurationS:optNum('customMinDurationS'),maxDurationS:optNum('customMaxDurationS'),minFrames:optNum('customMinFrames'),maxFrames:optNum('customMaxFrames'),requiredCameras:reqCams,channelBounds:bounds},nas:{defaultIndexMode:document.getElementById('nasDefaultIndexMode')?.value||'strict',fastCache:Boolean(document.getElementById('nasFastCache')?.checked),autoPreviewAfterQc:Boolean(document.getElementById('nasAutoPreview')?.checked),maxScanFiles:Number(document.getElementById('nasMaxScanFiles')?.value||250000),diagnosticsMaxFramesPerEpisode:Number(document.getElementById('nasDiagnosticsMaxFrames')?.value??96)},issueWeights:settings.issueWeights},user:authUser?.name||'林晓雯'};try{const response=await fetch('/api/settings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}),data=await response.json();if(!response.ok)throw new Error(data.error||'门禁保存失败');extWrite('embodiedQualitySettings',data.settings);moduleTemplates.quality=qualityRulesTemplate();showPage('quality');showToast('质量门禁、具身厂规与 NAS 加速配置已保存')}catch(error){showToast(error.message)}finally{button.disabled=false}};
    document.getElementById('qualityRunNow').onclick=async()=>{const button=document.getElementById('qualityRunNow');button.disabled=true;button.textContent='正在执行…';try{const batch=await createQcBatch('全部数据','标准质检','全部模型');if(!batch){showToast('当前没有可检测的数据');return}moduleTemplates.quality=qualityRulesTemplate();showPage('quality');updateRulesOverview();showToast(`规则执行完成：${batch.total} 个资产，${batch.issueCount} 个问题`)}catch(error){showToast(error.message)}finally{button.disabled=false}};
  }
  function issuesTemplate(){
    const issues=extRead('embodiedIssues',[]),open=issues.filter(item=>item.status!=='已关闭'),high=open.filter(item=>item.level==='高'),review=open.filter(item=>item.status==='待复核'),deep=open.filter(item=>item.metric==='语义深度解析'),closed=issues.filter(item=>item.status==='已关闭');
    return m(`
      [div class="ext-kpis"]
        [div class="ext-kpi"][span]未关闭问题[/span][b]${open.length}[/b][small]来自证据型质检结果[/small][/div]
        [div class="ext-kpi"][span]高优先级[/span][b]${high.length}[/b][small]阻断数据验收[/small][/div]
        [div class="ext-kpi"][span]待复核[/span][b]${review.length}[/b][small]等待质量负责人确认[/small][/div]
        [div class="ext-kpi"][span]累计关闭[/span][b]${closed.length}[/b][small]保留完整处置记录[/small][/div]
      [/div]
      [section class="panel"]
        [div class="panel-head"][div][div class="panel-title"]质量问题工单[/div][div class="panel-sub"]问题来自可追溯质检证据；关闭必须由服务端复检确认[/div][/div][div class="row-actions"][button class="btn" id="issuesLerobotCheck"${deep.length?'':' disabled'}][i data-lucide="file-check-2"][/i]LeRobot 深度校验${deep.length?`（${deep.length}）`:''}[/button][button class="btn primary" id="issuesAutoCheck"][i data-lucide="scan-search"][/i]执行证据复检[/button][button class="btn" id="issuesRefresh"][i data-lucide="refresh-cw"][/i]刷新[/button][/div][/div]
        [div class="ext-toolbar"]
          [div class="search"][i data-lucide="search"][/i][input id="issueSearch" placeholder="搜索工单、资产或检测项" /][/div]
          [select class="filter-select" id="issueStatus"][option value="open"]未关闭[/option][option value="all"]全部状态[/option][option]待处理[/option][option]处理中[/option][option]待复核[/option][option]已关闭[/option][/select]
          [select class="filter-select" id="issueLevel"][option value="all"]全部等级[/option][option]高[/option][option]中[/option][/select]
        [/div]
        [div class="table-scroll"][table class="module-table ext-table"][thead][tr][th]工单 / 资产[/th][th]问题证据[/th][th]复核结论[/th][th]类型[/th][th]等级[/th][th]负责人[/th][th]状态[/th][th]操作[/th][/tr][/thead][tbody id="issueRows"][/tbody][/table][/div]
      [/section]`);
  }
  function renderIssueRows(){
    const body=document.getElementById('issueRows');if(!body)return;
    const query=(document.getElementById('issueSearch')?.value||'').trim().toLowerCase(),status=document.getElementById('issueStatus')?.value||'open',level=document.getElementById('issueLevel')?.value||'all';
    const rows=extRead('embodiedIssues',[]).filter(issue=>(status==='all'||(status==='open'?issue.status!=='已关闭':issue.status===status))&&(level==='all'||issue.level===level)&&(`${issue.id} ${issue.assetId} ${issue.assetName} ${issue.metric} ${issue.detail}`.toLowerCase().includes(query)));
    body.innerHTML=rows.length?rows.map(issue=>m(`[tr][td][b]${escapeHtml(issue.id)}[/b][br][small]${escapeHtml(issue.assetName||issue.assetId)}[/small][/td][td][b]${escapeHtml(issue.metric)}[/b][br][small]${escapeHtml(issue.detail)}[/small][/td][td]${issue.verification?`[span class="status ${issue.verification.verified?'low':'medium'}"]${issue.verification.verified?'证据通过':'仍需处理'}[/span][br][small]${escapeHtml(issue.verification.reason||'')}[/small]`:'[span class="status medium"]未复检[/span]'}[/td][td]${typeBadge(issue.type)}[/td][td][span class="status ${issue.level==='高'?'high':'medium'}"]${escapeHtml(issue.level)}[/span][/td][td]${escapeHtml(issue.assignee||'未分配')}[/td][td]${statusBadge(issue.status)}[/td][td][button class="btn" data-issue-review="${escapeHtml(issue.id)}"${issue.status==='已关闭'?' disabled':''}]复检[/button][button class="btn primary" data-issue-edit="${escapeHtml(issue.id)}"]处理[/button][/td][/tr]`)).join(''):m('[tr][td colspan="8"][div class="empty-inline"]当前筛选范围内没有质量问题[/div][/td][/tr]');
    body.querySelectorAll('[data-issue-edit]').forEach(button=>button.onclick=()=>openIssueEditor(button.dataset.issueEdit));
    body.querySelectorAll('[data-issue-review]').forEach(button=>button.onclick=()=>recheckIssues([button.dataset.issueReview],button));
  }
  function openIssueEditor(issueId){
    const issue=extRead('embodiedIssues',[]).find(item=>item.id===issueId);if(!issue)return;
    const asset=getAllAssets().find(item=>item.id===issue.assetId),role=asset?.bundleRole||'';
    const guidance=issue.metric==='语义深度解析'?'运行“LeRobot 深度校验”，平台将读取 Parquet 内部列、行数、动作/观测向量和索引顺序。通过后对应问题由证据复检自动关闭；失败时按缺失列或逆序证据修复原始数据。':role==='meta'&&/字段|结构/.test(issue.metric+issue.detail)?'该文件属于 meta 元数据分组。执行证据复检会检查元数据记录和字段结构；仍保留时，检查 JSON/JSONL 是否为空或内容损坏。':/视频|分辨率|时长/.test(issue.metric+issue.detail)?'重新导出或补传可播放的原始视频，确认时长大于 0 且分辨率达到门禁；然后执行证据复检。':'按问题证据修复原始数据或补齐关联文件，然后执行证据复检。问题不会因只填写说明而关闭。';
    const box=document.getElementById('modelPicker');
    box.innerHTML=m(`[div class="search-box" style="width:min(580px,calc(100vw - 30px))"]
      [div class="popover-head"][span]处理质量问题 · ${escapeHtml(issue.id)}[/span][button class="close" id="issueEditorClose"][i data-lucide="x"][/i][/button][/div]
      [div style="padding:17px"]
        [div class="issue-evidence"][b]${escapeHtml(issue.metric)}[/b][span]${escapeHtml(issue.assetName||issue.assetId)} · ${escapeHtml(issue.type)}${role?` · ${escapeHtml(asset.bundleRoleLabel||role)}`:''} · ${escapeHtml(issue.level)}优先级[/span][p]${escapeHtml(issue.detail)}[/p][/div]
        [div class="issue-evidence" style="border-left-color:${issue.verification?.verified?'var(--green)':'var(--amber)'};background:${issue.verification?.verified?'#f4fbf7':'#fffaf0'}"][b]服务端复核证据</b][span]${issue.verification?`${issue.verification.verified?'证据已验证':'仍需处理'} · ${escapeHtml(issue.verification.checkedAt||'')}`:'尚未执行复检'}[/span][p]${escapeHtml(issue.verification?.reason||'保存处理状态前，请先执行一次证据复检。')}[/p][/div]
        [div class="issue-evidence" style="border-left-color:var(--amber);background:#fffaf0"][b]处理建议[/b][p]${escapeHtml(guidance)}</p][/div]
        [div class="issue-evidence issue-locations"][b]文件与定位证据[/b][p]${escapeHtml(issue.relativePath||asset?.relativePath||issue.assetName)}[/p][small]源 SHA-256：${escapeHtml(issue.sourceSha256||'待重新检测')}[/small]${(issue.locations||[]).slice(0,25).map(location=>`[p][code]${escapeHtml(location.field||location.code)} · ${location.row!=null?`行 ${location.row}（从 0 开始）`:'文件级'}${location.time!=null?` · ${location.time}s`:''}[/code][br]${escapeHtml(location.message)}[br]实际：${escapeHtml(JSON.stringify(location.actual))} · 期望：${escapeHtml(JSON.stringify(location.expected))}[/p]`).join('')}[/div]
        [div class="issue-repair-actions"]${can('资产上传','资产管理')?`[button class="btn" id="replaceIssueFile"]替换已修复文件[/button][button class="btn" id="supplementIssueFiles"]补齐本批缺失文件[/button]`:''}${asset?.inspection?.production?.media?.findings?.some(item=>['black_frames','frozen_frames'].includes(item.code))&&can('运行质检','平台设置')?'[button class="btn" id="reviewMediaCandidate"]判定媒体候选可接受[/button]':''}[button class="btn" id="exportIssueEvidence"]导出问题证据[/button][/div]
        [div class="form-row"][div class="field"][label]负责人[/label][input class="input" id="issueAssignee" value="${escapeHtml(issue.assignee||'未分配')}" /][/div][div class="field"][label]处理状态[/label][select id="issueEditStatus"]${['待处理','处理中','待复核',...(issue.status==='已关闭'?['已关闭']:[])].map(name=>`[option${issue.status===name?' selected':''}]${name}[/option]`).join('')}[/select][/div][/div]
        [div class="field"][label]处置说明[/label][textarea id="issueResolution" placeholder="填写复现、修复或复核依据"]${escapeHtml(issue.resolution||'')}[/textarea][/div]
      [/div]
      [div class="modal-foot"][button class="btn" id="issueEditorCancel"]取消[/button][button class="btn" id="issueEditorReview"][i data-lucide="scan-search"][/i]重新复核</button][button class="btn primary" id="issueEditorSave"][i data-lucide="save"][/i]保存处理结果[/button][/div]
    [/div]`);
    box.classList.add('show');lucide.createIcons();
    const close=()=>box.classList.remove('show');document.getElementById('issueEditorClose').onclick=close;document.getElementById('issueEditorCancel').onclick=close;
    document.getElementById('replaceIssueFile')?.addEventListener('click',()=>repairIssueFiles(issue,asset,false));
    document.getElementById('supplementIssueFiles')?.addEventListener('click',()=>repairIssueFiles(issue,asset,true));
    document.getElementById('reviewMediaCandidate')?.addEventListener('click',async()=>{try{const note=document.getElementById('issueResolution').value.trim(),response=await fetch('/api/issues/review-media',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:issue.id,note})}),data=await response.json();if(!response.ok)throw new Error(data.error);await syncServerState();openIssueEditor(issue.id);showToast('人工判定已留痕；解码、时间戳和同步错误仍需修复')}catch(error){showToast(error.message)}});
    document.getElementById('exportIssueEvidence').onclick=()=>{const url=URL.createObjectURL(new Blob([JSON.stringify(issue,null,2)],{type:'application/json'})),link=document.createElement('a');link.href=url;link.download=`${issue.id}-evidence.json`;link.click();URL.revokeObjectURL(url)};
    document.getElementById('issueEditorReview').onclick=async()=>{const button=document.getElementById('issueEditorReview');button.disabled=true;try{await recheckIssues([issue.id],button,true);const updated=extRead('embodiedIssues',[]).find(item=>item.id===issue.id);if(updated){issue.verification=updated.verification;issue.status=updated.status;issue.resolution=updated.resolution;openIssueEditor(issue.id)}}catch(error){showToast(error.message)}finally{button.disabled=false}};
    document.getElementById('issueEditorSave').onclick=async()=>{
      const save=document.getElementById('issueEditorSave'),payload={id:issue.id,assignee:document.getElementById('issueAssignee').value,status:document.getElementById('issueEditStatus').value,resolution:document.getElementById('issueResolution').value.trim(),user:'林晓雯'};
      if(payload.status==='已关闭'&&issue.verification?.verified!==true){showToast('关闭问题前请先执行服务端证据复检');return}
      if(payload.status==='已关闭'&&!payload.resolution){showToast('关闭问题前必须填写处置说明');return}
      save.disabled=true;
      try{const response=await fetch('/api/issues/update',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}),data=await response.json();if(!response.ok)throw new Error(data.error||'问题单保存失败');const list=extRead('embodiedIssues',[]).map(item=>item.id===issue.id?data.issue:item);extWrite('embodiedIssues',list);updateProductionIndicators();close();moduleTemplates.issues=issuesTemplate();showPage('issues');showToast(`问题 ${issue.id} 已更新`)}catch(error){showToast(error.message)}finally{save.disabled=false}
    };
  }
  function repairIssueFiles(issue,asset,folder){
    if(!asset){showToast('关联资产不存在');return}
    const input=document.createElement('input');input.type='file';input.multiple=folder;if(folder)input.setAttribute('webkitdirectory','');
    input.onchange=async()=>{
      try{
        const files=[...input.files],existing=getAssets().filter(item=>item.bundleId===asset.bundleId),canonical=value=>String(value).replaceAll('\\','/').replace(/^.*?\/(?=(?:meta|data|videos?|trajectory)\/)/i,'');let count=0;
        if(!folder&&(files.length!==1||files[0].name!==asset.name))throw new Error(`请选择修复后的同名文件：${asset.name}`);
        for(const file of files){
          if(isImportNoise(file))continue;
          const relative=canonical(file.webkitRelativePath||file.name),match=folder?existing.find(item=>canonical(item.relativePath||item.name)===relative):asset;
          if(folder&&match?.serverFile)continue;
          const role=detectImportGroup(file),metadata=match||{...asset,id:`AST-${uploadIdentity()}`,name:file.name,format:file.name.split('.').pop().toUpperCase(),relativePath:relative,bundleRole:role,inspection:null,serverFile:null,mediaMetadata:null};
          await resumableUpload(file,metadata);count++;
        }
        await syncServerState();showToast(`已${folder?'补齐':'替换'} ${count} 个文件；正在复检本批问题`);
        const ids=extRead('embodiedIssues',[]).filter(item=>item.status!=='已关闭'&&existing.some(source=>source.id===item.assetId)).map(item=>item.id);
        await createQcBatch('全部数据','标准质检','全部模型',getAssets().filter(item=>item.bundleId===asset.bundleId).map(item=>item.id));
        await syncServerState();openIssueEditor(issue.id);
      }catch(error){showToast(`${error.message}；已完成文件会保留，请修正后重试`)}finally{input.remove()}
    };
    input.click();
  }
  async function recheckIssues(issueIds,button=null,silent=false){
    const originalText=button?.innerHTML;
    if(button){button.disabled=true;button.textContent='正在读取证据…'}
    try{
      const response=await fetch('/api/issues/recheck',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({template:'标准质检',issueIds})}),data=await response.json();
      if(!response.ok)throw new Error(data.error||'自动复核失败');
      extWrite('embodiedIssues',data.issues||[]);
      if(data.batch)extWrite('embodiedQcBatches',[data.batch,...extRead('embodiedQcBatches',[]).filter(item=>item.id!==data.batch.id)].slice(0,100));
      if(data.runs)extWrite('embodiedRuns',data.runs);
      updateProductionIndicators();moduleTemplates.issues=issuesTemplate();
      if(!silent){showPage('issues');showToast(`证据复检完成：检查 ${data.checked||0} 条，自动关闭 ${data.closed||0} 条，保留 ${data.remaining||0} 条${data.manual?`，另有 ${data.manual} 条需人工复核`:''}`)}
      return data;
    }catch(error){showToast(error.message);throw error}
    finally{if(button){button.disabled=false;if(originalText)button.innerHTML=originalText;lucide.createIcons()}}
  }
  function bindIssues(){
    renderIssueRows();
    ['issueSearch','issueStatus','issueLevel'].forEach(id=>document.getElementById(id)?.addEventListener(id==='issueSearch'?'input':'change',renderIssueRows));
    document.getElementById('issuesLerobotCheck').onclick=async()=>{const button=document.getElementById('issuesLerobotCheck'),deep=extRead('embodiedIssues',[]).filter(item=>item.status!=='已关闭'&&item.metric==='语义深度解析'&&item.assetId),assetIds=[...new Set(deep.map(item=>item.assetId))];if(!assetIds.length){showToast('当前没有待执行的 LeRobot 深度校验');return}button.disabled=true;button.textContent='正在解析 LeRobot…';try{const response=await fetch('/api/assets/lerobot-deep-check',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({assetIds,template:'标准质检'})}),data=await response.json();if(!response.ok)throw new Error(data.error||'LeRobot 深度校验失败');if(data.assets)saveAssets(data.assets);extWrite('embodiedIssues',data.issues||[]);extWrite('embodiedQcBatches',[data.batch,...extRead('embodiedQcBatches',[]).filter(item=>item.id!==data.batch?.id)].slice(0,100));extWrite('embodiedRuns',data.runs||extRead('embodiedRuns',[]));updateProductionIndicators();moduleTemplates.issues=issuesTemplate();showPage('issues');const passed=(data.report?.files||[]).filter(item=>item.status==='verified').length,failed=(data.report?.files||[]).length-passed,pluginSummary=(data.embodied||[]).map(report=>`${report.detection?.format||'dataset'} ${report.info?.episodes??'?'} Episode · ${report.validation?.score??'?'} 分`).join('；');showToast(`LeRobot 深度校验完成：字段通过 ${passed} 个${failed?`，结构异常 ${failed} 个`:''}${pluginSummary?`；Embodied Data：${pluginSummary}`:''}`)}catch(error){showToast(error.message)}finally{button.disabled=false;button.innerHTML=m(`[i data-lucide="file-check-2"][/i]LeRobot 深度校验`);lucide.createIcons()}};
    document.getElementById('issuesAutoCheck').onclick=async()=>{const button=document.getElementById('issuesAutoCheck'),open=extRead('embodiedIssues',[]).filter(item=>item.status!=='已关闭'&&item.assetId);if(!open.length){showToast('当前没有需要复检的未关闭问题');return}await recheckIssues(open.map(item=>item.id),button)};
    document.getElementById('issuesRefresh').onclick=async()=>{const button=document.getElementById('issuesRefresh');button.disabled=true;try{const response=await fetch('/api/issues',{cache:'no-store'}),data=await response.json();if(!response.ok)throw new Error(data.error||'刷新失败');extWrite('embodiedIssues',data.issues||[]);moduleTemplates.issues=issuesTemplate();showPage('issues');showToast('问题清单已刷新')}catch(error){showToast(error.message)}finally{button.disabled=false}};
  }
  function formatBytes(value){const bytes=Number(value||0);if(bytes<1024)return `${bytes} B`;const units=['KB','MB','GB','TB'];let size=bytes,index=-1;do{size/=1024;index++}while(size>=1024&&index<units.length-1);return `${size.toFixed(size>=10?1:2)} ${units[index]}`}
  function bindOpsPanel(){
    const content=document.getElementById('moduleContent');if(!content||document.getElementById('productionOps'))return;
    content.insertAdjacentHTML('afterbegin',m(`[section class="panel ops-panel" id="productionOps"][div class="panel-head"][div][div class="panel-title"]生产运行状态[/div][div class="panel-sub"]事务持久化、断点续传、真实质检与完整备份[/div][/div][div style="display:flex;gap:8px"][button class="btn" id="reconcileStorage"][i data-lucide="hard-drive-check"][/i]校验存储[/button][button class="btn" id="createBackup"][i data-lucide="database-backup"][/i]创建完整备份[/button][/div][/div][div class="ops-grid"][div][span]服务状态[/span][b id="opsService"]检查中…[/b][/div][div][span]原始文件[/span][b id="opsFiles"]--[/b][/div][div][span]存储占用[/span][b id="opsStorage"]--[/b][/div][div][span]未关闭问题[/span][b id="opsIssues"]--[/b][/div][/div][div class="ops-note" id="opsNote"]正在读取服务端运行状态[/div][/section]`));
    const refresh=async()=>{try{const response=await fetch('/api/ops',{cache:'no-store'}),data=await response.json();if(!response.ok)throw new Error(data.error||'服务状态不可用');document.getElementById('opsService').textContent='运行中';document.getElementById('opsFiles').textContent=`${data.storage.files} 个`;document.getElementById('opsStorage').textContent=formatBytes(data.storage.bytes);document.getElementById('opsIssues').textContent=data.issuesOpen;document.getElementById('opsNote').textContent=`已运行 ${Math.floor(data.uptimeSeconds/60)} 分钟 · 可用空间 ${formatBytes(data.storage.freeBytes)} · 流式上传已启用`}catch(error){document.getElementById('opsService').textContent='不可用';document.getElementById('opsNote').textContent=error.message}};
    document.getElementById('createBackup').onclick=async()=>{const button=document.getElementById('createBackup');button.disabled=true;try{const response=await fetch('/api/backup',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}),data=await response.json();if(!response.ok)throw new Error(data.error||'快照创建失败');showToast(`完整备份已创建并校验：${data.backup}`);refresh()}catch(error){showToast(error.message)}finally{button.disabled=false}};
    document.getElementById('reconcileStorage').onclick=async()=>{const button=document.getElementById('reconcileStorage');button.disabled=true;try{const response=await fetch('/api/storage/reconcile',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}),data=await response.json();if(!response.ok)throw new Error(data.error||'存储校验失败');const report=data.report;showToast(report.healthy?'存储一致性校验通过':`发现 ${report.missing.length+report.sizeMismatch.length+report.orphan.length} 项存储异常`);document.getElementById('opsNote').textContent=report.healthy?`存储校验通过 · ${report.referencedFiles} 个文件 · ${new Date(report.checkedAt).toLocaleString('zh-CN',{hour12:false})}`:`存储异常：缺失 ${report.missing.length} · 大小不一致 ${report.sizeMismatch.length} · 孤儿 ${report.orphan.length}`}catch(error){showToast(error.message)}finally{button.disabled=false}};
    refresh();
    if(!document.getElementById('opsGovernanceHub')){
      const hub=document.createElement('div');hub.id='opsGovernanceHub';
      hub.innerHTML=`
        <section class="p23-card" id="opsLedgerCard"><div class="p23-head"><div><h3>运行中心：磁盘健康（&lt;200 GiB 预警）与 Raw → Episode 流水账</h3><small>实时监控本机/NAS 卷余量、任务池状态与各批次物化入库进度</small></div><button class="btn" id="opsLedgerRefresh" type="button">刷新流水账</button></div><div id="opsLedgerBody"><div class="empty-inline">正在加载运行中心流水账…</div></div></section>
        <section class="p23-card" id="opsWorkloadCard"><div class="p23-head"><div><h3>人员/机台工作量对账与我的待办</h3><small>区分主责与协作且不重复计功，显式统计未评级与待复核缺口</small></div><div class="row-actions"><select class="select" id="opsWorkloadRange"><option value="all">全部时间</option><option value="today">最近 24 小时</option><option value="7d">近 7 天</option><option value="30d">近 30 天</option></select><button class="btn" id="opsWorkloadExport" type="button">导出工作量 CSV</button></div></div><div id="opsTodosBody"></div><div id="opsWorkloadBody"><div class="empty-inline">正在加载工作量对账…</div></div></section>
        <section class="p23-card" id="opsModulesCard"><div class="p23-head"><div><h3>Core + 可插拔扩展模块注册表</h3><small>Core 底座锁定保护闭环完整；格式与运营扩展可按需启停并记入审计</small></div></div><div class="p23-mod-grid" id="opsModulesGrid"><div class="empty-inline">正在加载模块目录…</div></div></section>`;
      const opsEl=document.getElementById('productionOps');
      if(opsEl?.parentNode)opsEl.parentNode.insertBefore(hub,opsEl.nextSibling);
      let latestWorkload=null;
      const loadLedger=async()=>{
        const body=document.getElementById('opsLedgerBody');if(!body)return;
        try{
          const resp=await rawFetch('/api/operations/ledger',{cache:'no-store'}),d=await resp.json();
          const vols=(d.volumes||[]).map(v=>`<div class="p23-stat"><span>${escapeHtml(v.label)}</span><b>${v.freeGiB} / ${v.totalGiB} GiB</b><small style="color:${v.alertLevel==='critical'?'#dc2626':v.alertLevel==='warning'?'#d97706':'#16a34a'}">${escapeHtml(v.alertMessage)}</small></div>`).join('');
          const alerts=(d.alerts||[]).map(a=>`<div class="p23-alert ${a.level==='critical'?'critical':''}">${escapeHtml(a.title)}：${escapeHtml(a.detail)}</div>`).join('');
          const rows=(d.bundles||[]).slice(0,20).map(b=>`<tr><td><b>${escapeHtml(b.bundleName)}</b><br><small>${escapeHtml(b.provenanceVersion)}</small></td><td>${b.episodes} 条 / ${b.frames} 帧</td><td>${b.passed} 通过 · ${b.pending} 待检 · ${b.failed} 异常</td><td>S:${b.tierS} / A:${b.tierA} · ${b.segmented} 已分段</td><td>${escapeHtml(b.primaryOwner||'未指派')}</td></tr>`).join('');
          body.innerHTML=`<div class="p23-grid">${vols}<div class="p23-stat"><span>后台资源池队列</span><b>运行 ${d.jobs?.running||0} · 排队 ${d.jobs?.queued||0}</b><small>失败/中断 ${d.jobs?.failed||0} · 已完成 ${d.jobs?.succeeded||0}</small></div></div>${alerts}<div class="table-scroll" style="margin-top:8px"><table class="module-table"><thead><tr><th>批次 / 溯源模式</th><th>规模</th><th>质检流水</th><th>分级 / 分段</th><th>主责人</th></tr></thead><tbody>${rows||'<tr><td colspan="5"><div class="empty-inline">暂无入库批次</div></td></tr>'}</tbody></table></div>`;
        }catch(e){body.textContent=e.message}
      };
      const loadWorkload=async()=>{
        const wBody=document.getElementById('opsWorkloadBody'),tBody=document.getElementById('opsTodosBody'),range=document.getElementById('opsWorkloadRange')?.value||'all';
        try{
          const [wr,tr]=await Promise.all([rawFetch(`/api/analytics/workload?range=${encodeURIComponent(range)}`,{cache:'no-store'}).then(r=>r.json()),rawFetch('/api/collaboration/todos',{cache:'no-store'}).then(r=>r.json())]);
          latestWorkload=wr;
          const todos=tr?.todos||[];
          if(tBody)tBody.innerHTML=todos.length?`<div class="p23-alert ok">我的待办批次（${todos.length}）：${todos.map(t=>`${escapeHtml(t.bundleName)}（${escapeHtml(t.roles.join('/'))} · 待检 ${t.qcPending} · 未定级 ${t.ungraded}）`).join('；')}</div>`:'<div class="ops-note" style="margin:0">当前账号暂无指派待办批次（可在“生产批次”页指派）。</div>';
          const mRows=(wr.members||[]).map(m=>`<tr><td><b>${escapeHtml(m.name)}</b></td><td>${m.importedEpisodes}</td><td>S:${m.gradedS} / A:${m.gradedA} / 否:${m.gradedFail}</td><td>${m.segmentedEpisodes}</td><td>主责 ${m.assignedPrimaryBatches} · 协作 ${m.assignedCollaboratorBatches}</td></tr>`).join('');
          const rRows=(wr.robots||[]).map(r=>`<tr><td><b>${escapeHtml(r.robot)}</b></td><td>${r.episodes}</td><td>${r.frames}</td><td>${r.passedQc}</td><td>S:${r.tierS} / A:${r.tierA} / 未评:${r.ungraded}</td></tr>`).join('');
          if(wBody)wBody.innerHTML=`<div class="p23-grid"><div class="p23-stat"><span>统计窗口 Episode</span><b>${wr.summary?.totalEpisodes||0}</b></div><div class="p23-stat"><span>已完成分段</span><b>${wr.summary?.segmentedCount||0}</b></div><div class="p23-stat"><span>未定级缺口</span><b>${wr.summary?.ungradedCount||0}</b></div><div class="p23-stat"><span>未通过质检缺口</span><b>${wr.summary?.unverifiedQcCount||0}</b></div></div><div class="table-scroll" style="margin-top:8px"><table class="module-table"><thead><tr><th>成员</th><th>导入数</th><th>人工定级 (S/A/否)</th><th>分段数</th><th>指派批次（不重复计功）</th></tr></thead><tbody>${mRows||'<tr><td colspan="5"><div class="empty-inline">暂无成员工作量记录</div></td></tr>'}</tbody></table></div><div class="table-scroll" style="margin-top:8px"><table class="module-table"><thead><tr><th>机台 / 节点</th><th>Episode</th><th>总帧数</th><th>质检通过</th><th>评级分布</th></tr></thead><tbody>${rRows||'<tr><td colspan="5"><div class="empty-inline">暂无机台工作量记录</div></td></tr>'}</tbody></table></div>`;
        }catch(e){if(wBody)wBody.textContent=e.message}
      };
      const loadModules=async()=>{
        const grid=document.getElementById('opsModulesGrid');if(!grid)return;
        try{
          const resp=await rawFetch('/api/modules',{cache:'no-store'}),d=await resp.json();
          grid.innerHTML=(d.modules||[]).map(mod=>`<div class="p23-mod"><div class="p23-mod-top"><b>${escapeHtml(mod.name)}</b><span class="tier-pill ${mod.locked?'tier-a':mod.enabled?'tier-s':'tier-none'}">${mod.locked?'Core 锁定':mod.enabled?'扩展已启用':'已停用'}</span></div><small style="color:var(--muted)">${escapeHtml(mod.id)} · v${escapeHtml(mod.version)}</small><p>${escapeHtml(mod.description||'')}</p>${mod.locked?'':`<div><button class="btn" type="button" data-mod-toggle="${escapeHtml(mod.id)}" data-mod-next="${mod.enabled?'0':'1'}">${mod.enabled?'停用扩展':'启用扩展'}</button></div>`}</div>`).join('');
          grid.querySelectorAll('[data-mod-toggle]').forEach(btn=>btn.onclick=async()=>{
            btn.disabled=true;
            try{const r=await rawFetch('/api/modules/toggle',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:btn.dataset.modToggle,enabled:btn.dataset.modNext==='1'})}),res=await r.json();if(!r.ok)throw new Error(res.error||'切换失败');showToast(`${res.module.name} 已${res.module.enabled?'启用':'停用'}`);loadModules()}catch(e){showToast(e.message)}finally{btn.disabled=false}
          });
        }catch(e){grid.textContent=e.message}
      };
      document.getElementById('opsLedgerRefresh')?.addEventListener('click',loadLedger);
      document.getElementById('opsWorkloadRange')?.addEventListener('change',loadWorkload);
      document.getElementById('opsWorkloadExport')?.addEventListener('click',()=>downloadCsv('workload-analytics.csv',latestWorkload?.members||[]));
      loadLedger();loadWorkload();loadModules();
    }
    lucide.createIcons();
  }
  function bindDeletePermissionButtons(){
    if(authUser?.isPlatformOwner!==true)return;
    document.querySelectorAll('#serverMemberRows tr').forEach(row=>{const statusButton=row.querySelector('[data-member-status]'),cell=row.lastElementChild;if(!statusButton||!cell)return;const member=extRead('embodiedMembers',[]).find(item=>item.id===statusButton.dataset.memberId);if(!member||member.id===authUser.id||cell.querySelector('[data-delete-permission]'))return;const button=document.createElement('button');button.className='btn';button.textContent=member.canDeleteData?'收回删除权限':'开通删除权限';button.title='仅平台所有者可管理';button.dataset.deletePermission=member.id;button.onclick=async()=>{button.disabled=true;try{const response=await fetch('/api/members/delete-permission',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:member.id,canDeleteData:!member.canDeleteData})}),data=await response.json();if(!response.ok)throw new Error(data.error||'删除数据权限更新失败');extWrite('embodiedMembers',data.members||[]);moduleTemplates.users=usersTemplate();showPage('users');showToast(data.member.canDeleteData?'已开通删除数据权限':'已收回删除数据权限')}catch(error){button.disabled=false;showToast(error.message)}};cell.appendChild(button)})
  }
  function enforcePageActions(){
    const rules=[
      [['assetImportBtn','episodeAttachVideo'],['资产上传','资产管理']],
      [['assetQcPending','runQcBtn','qcRunBtn','qualityRunNow'],['运行质检','资产管理']],
      [['qualitySettingsSave','qualityRuleAdd'],['规则管理']],
      [['generateAnnotations'],['标注查看','标注审核']],
      [['approveAnnotation','rejectAnnotation'],['标注审核','资产管理']],
      [['createExport','datasetBuild'],['数据集发布']],
      [['trainingCreate'],['训练调度']],
      [['feedbackSave'],['失败样本回流','训练调度']],
      [['taskCreateInline'],['采集任务']],
      [['nodeRegister','diagnoseNodes'],['节点管理']],
      [['memberRegister'],['成员管理']],
      [['issueEditorSave'],['问题处置']],
      [['createBackup','reconcileStorage'],['平台设置']],
      [['modelAdd','modelSave'],['模型关联','训练调度']]
    ];
    rules.forEach(([ids,permissions])=>ids.forEach(id=>{const element=document.getElementById(id);if(element)element.hidden=!can(...permissions)}));
    document.querySelectorAll('[data-task-status]').forEach(element=>element.hidden=!can('采集任务'));
    document.querySelectorAll('[data-training-status]').forEach(element=>element.hidden=!can('训练调度'));
    document.querySelectorAll('[data-dataset-status]').forEach(element=>element.hidden=!can('数据集发布'));
    document.querySelectorAll('[data-member-status]').forEach(element=>element.hidden=!can('成员管理'));
  }
  function bindExtensionPage(key){
    if(key==='intake')bindIntake();
    if(key==='workflow')bindWorkflow();
    if(key==='episodes')bindEpisodes();
    if(key==='annotation')bindAnnotation();
    if(key==='exports')bindExports();
    if(key==='nodes')bindNodes();
    if(key==='audit')bindAudit();
    if(key==='runs')bindRuns();
    if(key==='assets')bindAssetsPage();
    if(key==='tasks')bindTasksPage();
    if(key==='qc')bindQcPage();
    if(key==='models')bindModelsPage();
    if(key==='issues')bindIssues();
    if(key==='jobs')bindJobs();
    if(key==='users')bindDeletePermissionButtons();
    if(key==='quality')bindQualityPage();
    if(key==='datasets')bindDatasets();
    if(key==='training')bindTraining();
    if(key==='users')bindUsers();
    if(key==='settings')bindOpsPanel();
    enforcePageActions();
    lucide.createIcons();
  }
  function downloadJson(filename,data){const blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json;charset=utf-8'});downloadBlob(filename,blob);addAudit('下载数据文件',filename,'本地生成并下载')}
  function downloadCsv(filename,rows){if(!rows.length){showToast('当前没有可导出的数据');return}const keys=Object.keys(rows[0]),quote=value=>`"${String(value??'').replaceAll('"','""')}"`;const csv='\ufeff'+[keys.map(quote).join(','),...rows.map(row=>keys.map(key=>quote(row[key])).join(','))].join('\r\n');downloadBlob(filename,new Blob([csv],{type:'text/csv;charset=utf-8'}));showToast('文件已生成：'+filename)}
  function downloadBlob(filename,blob){const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=filename;document.body.appendChild(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000)}
  async function refreshNotifications(){const box=document.getElementById('noticeList');if(!box)return;try{const response=await fetch('/api/notifications',{cache:'no-store'}),data=await response.json();if(!response.ok)throw new Error(data.error||'通知读取失败');box.innerHTML=data.items.length?data.items.map(item=>m(`[button class="notice-item" data-notice-page="${escapeHtml(item.page)}"][i style="background:${item.severity==='high'?'var(--red)':item.severity==='medium'?'var(--amber)':'var(--blue)'}"][/i][div][b]${escapeHtml(item.title)}[/b][small]${escapeHtml(item.detail)}[/small][/div][/button]`)).join(''):m('[div class="empty-inline" style="padding:30px"]当前没有待处理通知[/div]');box.querySelectorAll('[data-notice-page]').forEach(item=>item.onclick=()=>{document.getElementById('noticePopover').classList.remove('show');navigate(item.dataset.noticePage,document.querySelector(`.nav button[data-page="${item.dataset.noticePage}"]`))});const dot=document.querySelector('.notif-dot');if(dot)dot.style.display=data.unread?'':'none';document.getElementById('markNotices').disabled=!data.items.length}catch(error){box.innerHTML=m(`[div class="empty-inline" style="padding:30px"]${escapeHtml(error.message)}[/div]`)}}
  function installOverlays(){document.body.insertAdjacentHTML('beforeend',m(`
    [div class="popover" id="noticePopover"][div class="popover-head"][span]通知中心[/span][button class="link" id="markNotices"]全部已读[/button][/div][div class="popover-body" id="noticeList"][div class="empty-inline" style="padding:30px"]正在读取真实事件[/div][/div][/div]
    [div class="search-dialog" id="globalSearchDialog"][div class="search-box"][div class="search-input-wrap"][i data-lucide="search"][/i][input id="globalSearchInput" placeholder="搜索数据资产、Episode、任务、规则…" /][button class="close" data-close-search][i data-lucide="x"][/i][/button][/div][div class="search-results" id="globalSearchResults"][/div][/div][/div]
    [div class="search-dialog" id="episodeDialog"][/div]
    [div class="search-dialog" id="importWizard"][/div]
    [div class="search-dialog" id="modelPicker"][/div]
    [div class="search-dialog" id="qcReport"][/div]
    [div class="search-dialog" id="runDetail"][/div]
    [div class="search-dialog" id="healthDetailDialog"][/div]
    [div class="search-dialog" id="securityDialog"]
      [form class="search-box security-box" id="securityForm"]
        [div class="security-head"][div][b]账号安全[/b][small id="securityIdentity"][/small][/div][button class="close" type="button" id="securityClose" title="关闭"][i data-lucide="x"][/i][/button][/div]
        [div class="security-content"]
          [p]修改登录密码后，其他设备上的登录会话会立即失效。[/p]
          [div class="auth-error" id="securityError" hidden][/div]
          [div class="field"][label]当前密码[/label][input class="input" id="currentPassword" type="password" autocomplete="current-password" required /][/div]
          [div class="field"][label]新密码[/label][input class="input" id="newPassword" type="password" autocomplete="new-password" minlength="10" required placeholder="至少 10 位，包含字母和数字" /][/div]
          [div class="field"][label]确认新密码[/label][input class="input" id="confirmPassword" type="password" autocomplete="new-password" minlength="10" required /][/div]
        [/div]
        [div class="modal-foot"][button class="btn" type="button" id="securityCancel"]取消[/button][button class="btn primary" type="submit"][i data-lucide="key-round"][/i]更新密码[/button][/div]
      [/form]
    [/div]
    [div class="search-dialog" id="nodeCredentialDialog"]
      [div class="search-box security-box"]
        [div class="security-head"][div][b id="nodeCredentialTitle"]节点接入凭证[/b][small]令牌只显示这一次，请交给对应采集 Agent 安全保存。[/small][/div][button class="close" type="button" id="nodeCredentialClose" title="关闭"][i data-lucide="x"][/i][/button][/div]
        [div class="security-content"][p]Agent 上报时在请求头中携带 Authorization: Bearer &lt;令牌&gt;。平台只保存令牌摘要。</p>[code class="credential-value" id="nodeCredentialValue"][/code][/div]
        [div class="modal-foot"][button class="btn primary" type="button" id="nodeCredentialCopy"][i data-lucide="copy"][/i]复制凭证[/button][/div]
      [/div]
    [/div]`));
    ['importWizard','modelPicker','qcReport','runDetail','healthDetailDialog','securityDialog','nodeCredentialDialog'].forEach(id=>{const node=document.getElementById(id);node.onclick=event=>{if(event.target===node)node.classList.remove('show')}});
    const detailGrid=document.querySelector('#drawer .detail-grid');
    if(detailGrid&&!document.getElementById('detailModel'))detailGrid.insertAdjacentHTML('beforeend',m('[div class="detail-card"][span]关联模型[/span][b id="detailModel"]未关联[/b][/div][div class="detail-card"][span]采集场景 / 节点[/span][b id="detailSceneNode"]—[/b][/div]'));
    const notice=document.getElementById('noticePopover');document.getElementById('noticeBtn').onclick=event=>{event.stopPropagation();notice.classList.toggle('show');if(notice.classList.contains('show'))refreshNotifications()};document.addEventListener('click',event=>{if(!notice.contains(event.target)&&event.target.closest('#noticeBtn')===null)notice.classList.remove('show')});document.getElementById('markNotices').onclick=async()=>{const response=await fetch('/api/notifications/read',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}),data=await response.json();if(!response.ok){showToast(data.error||'通知状态保存失败');return}await refreshNotifications();showToast('真实通知已全部标记为已读')};
    const searchDialog=document.getElementById('globalSearchDialog');document.getElementById('globalSearch').onclick=()=>{searchDialog.classList.add('show');document.getElementById('globalSearchInput').focus();renderGlobalSearch('')};searchDialog.querySelector('[data-close-search]').onclick=()=>searchDialog.classList.remove('show');searchDialog.onclick=event=>{if(event.target===searchDialog)searchDialog.classList.remove('show')};document.getElementById('episodeDialog').onclick=event=>{if(event.target.id==='episodeDialog')event.currentTarget.classList.remove('show')};document.getElementById('globalSearchInput').oninput=event=>renderGlobalSearch(event.target.value);
    const securityDialog=document.getElementById('securityDialog'),closeSecurity=()=>securityDialog.classList.remove('show');document.getElementById('securityForm').onsubmit=changePassword;document.getElementById('securityClose').onclick=closeSecurity;document.getElementById('securityCancel').onclick=closeSecurity;
    const nodeCredentialDialog=document.getElementById('nodeCredentialDialog');document.getElementById('nodeCredentialClose').onclick=()=>nodeCredentialDialog.classList.remove('show');document.getElementById('nodeCredentialCopy').onclick=async()=>{try{await navigator.clipboard.writeText(document.getElementById('nodeCredentialValue').textContent);showToast('节点凭证已复制')}catch{showToast('复制失败，请手动选择凭证')}};
  }
  function renderGlobalSearch(query){const tasks=readStore(storageKey.tasks).map(task=>({title:task.name,sub:`采集任务 · ${task.type}`,page:'tasks',kind:'任务'})),assets=readStore(storageKey.assets).map(asset=>({title:asset.name,sub:`数据资产 · ${asset.type}`,page:'assets',kind:'资产'})),episodes=getEpisodes().map(ep=>({title:ep.id,sub:`${ep.scene} · ${ep.task}`,page:'episodes',kind:'Episode'})),nodes=extRead('embodiedNodes',[]).map(node=>({title:node.id,sub:`${node.site} · ${node.status} · ${node.type}`,page:'nodes',kind:'节点'})),datasets=extRead('embodiedDatasets',[]).map(item=>({title:`${item.name} ${item.version}`,sub:`数据集 · ${item.status}`,page:'datasets',kind:'数据集'})),members=extRead('embodiedMembers',[]).map(item=>({title:item.name,sub:`${item.role} · ${item.domain}`,page:'users',kind:'成员'})),logs=extRead('embodiedAudit').map(log=>({title:log.target,sub:`${log.action} · ${log.user}`,page:'audit',kind:'审计'}));const value=query.trim().toLowerCase(),items=[...assets,...episodes,...tasks,...nodes,...datasets,...members,...logs].filter(item=>!value||`${item.title} ${item.sub}`.toLowerCase().includes(value)).slice(0,12),box=document.getElementById('globalSearchResults');box.innerHTML=items.length?items.map(item=>m(`[button class="search-result" data-search-page="${item.page}"][span][b]${escapeHtml(item.title)}[/b][small]${escapeHtml(item.sub)}[/small][/span][span class="search-kind"]${item.kind}[/span][/button]`)).join(''):m('[div class="empty-inline"]没有匹配结果[/div]');box.querySelectorAll('[data-search-page]').forEach(button=>button.onclick=()=>{const nav=document.querySelector(`.nav button[data-page="${button.dataset.searchPage}"]`);document.getElementById('globalSearchDialog').classList.remove('show');navigate(button.dataset.searchPage,nav)})}
  ensureData();ensureAssets();installNavigation();installOverlays();
  document.querySelectorAll('[data-process-entry]').forEach(button=>button.onclick=()=>{const page=button.dataset.processEntry,navigation=document.querySelector(`.nav button[data-page="${page}"]`);navigate(page,navigation)});
  document.getElementById('processWorkflowLink')?.addEventListener('click',()=>navigate('workflow',document.querySelector('.nav button[data-page="workflow"]')));
  document.getElementById('allIssues').onclick=()=>navigate('issues',document.querySelector('.nav button[data-page="issues"]'));
  document.getElementById('ruleCenter').onclick=()=>navigate('quality',document.querySelector('.nav button[data-page="quality"]'));
  document.getElementById('healthDetail').onclick=openHealthDetail;
  document.getElementById('rangeSelect')?.remove();
  document.getElementById('trendDetail').onclick=()=>navigate('runs',document.querySelector('.nav button[data-page="runs"]'));
  document.getElementById('refreshBtn').onclick=async()=>{const button=document.getElementById('refreshBtn');button.disabled=true;try{const response=await fetch('/api/state',{cache:'no-store'});if(!response.ok)throw new Error('服务端数据读取失败');await syncServerState();showToast('已从服务端刷新数据')}catch(error){showToast(error.message)}finally{button.disabled=false}};
  initAuth().then(authenticated=>{if(authenticated)syncServerState()});
  moduleTemplates.intake=intakeTemplate();moduleTemplates.workflow=workflowTemplate();moduleTemplates.assets=assetsTemplate();moduleTemplates.tasks=tasksTemplate();moduleTemplates.qc=qcPageTemplate();moduleTemplates.runs=runsTemplate();moduleTemplates.models=modelsTemplate();moduleTemplates.episodes=episodeTemplate();moduleTemplates.annotation=annotationTemplate();moduleTemplates.jobs=jobsTemplate();moduleTemplates.exports=exportsTemplate();moduleTemplates.datasets=datasetsTemplate();moduleTemplates.training=trainingTemplate();moduleTemplates.nodes=nodesTemplate();moduleTemplates.users=usersTemplate();moduleTemplates.audit=auditTemplate();moduleTemplates.issues=issuesTemplate();moduleTemplates.quality=qualityRulesTemplate();
  const priorShowPage=showPage;
  showPage=function(key){
    if(key==='intake')moduleTemplates.intake=intakeTemplate();
    if(key==='workflow')moduleTemplates.workflow=workflowTemplate();
    if(key==='assets')moduleTemplates.assets=assetsTemplate();
    if(key==='tasks')moduleTemplates.tasks=tasksTemplate();
    if(key==='qc')moduleTemplates.qc=qcPageTemplate();
    if(key==='runs')moduleTemplates.runs=runsTemplate();
    if(key==='models')moduleTemplates.models=modelsTemplate();
    if(key==='annotation')moduleTemplates.annotation=annotationTemplate();
    if(key==='jobs')moduleTemplates.jobs=jobsTemplate();
    if(key==='exports')moduleTemplates.exports=exportsTemplate();
    if(key==='datasets')moduleTemplates.datasets=datasetsTemplate();
    if(key==='training')moduleTemplates.training=trainingTemplate();
    if(key==='nodes')moduleTemplates.nodes=nodesTemplate();
    if(key==='users')moduleTemplates.users=usersTemplate();
    if(key==='audit')moduleTemplates.audit=auditTemplate();
    if(key==='issues')moduleTemplates.issues=issuesTemplate();
    if(key==='quality')moduleTemplates.quality=qualityRulesTemplate();
    priorShowPage(key);
    bindExtensionPage(key);
  };
  handleImport=function(files){openImportWizard(files)};
  renderImportedAssets=function(){if(document.getElementById('assetRows'))renderAssetRows()};
  const oldSetDrawerData=setDrawerData;
  setDrawerData=function(name,type,scale){
    oldSetDrawerData(name,type,scale);
    const asset=findAsset(name),modelNode=document.getElementById('detailModel'),sceneNode=document.getElementById('detailSceneNode');
    if(modelNode)modelNode.textContent=asset?asset.model:'未关联';
    if(sceneNode)sceneNode.textContent=asset?`${asset.scene} · ${asset.node}`:'—';
    ['detailSync','detailCompleteness','detailSyncMetric'].forEach(id=>document.getElementById(id).textContent='未测量');
    ['detailCompletenessBar','detailSyncBar'].forEach(id=>document.getElementById(id).style.width='0%');
    document.getElementById('drawerExport').onclick=()=>{if(asset)downloadJson(`${asset.id}-detail.json`,asset)};
    const open=document.getElementById('drawerOpen');open.textContent=asset?.serverFile?'下载原始文件':'原始文件未上传';open.disabled=!asset?.serverFile;open.onclick=()=>{if(asset?.serverFile)location.href=`/api/assets/${encodeURIComponent(asset.id)}/file`};
  };
  document.getElementById('modalSubmit').onclick=async()=>{
    const button=document.getElementById('modalSubmit'),name=document.getElementById('taskName').value.trim(),type=document.getElementById('taskType').value,scene=document.getElementById('taskScene').value.trim(),nodeId=document.getElementById('taskNode').value,targetCount=Number(document.getElementById('taskTargetCount').value),acceptanceScore=Number(document.getElementById('taskAcceptanceScore').value),owner=document.getElementById('taskOwner').value.trim()||authUser?.name||'',deadline=document.getElementById('taskDeadline').value,description=document.getElementById('taskDescription').value.trim();
    if(!name){showToast('请填写任务名称');document.getElementById('taskName').focus();return}
    if(!scene){showToast('请填写采集场景');document.getElementById('taskScene').focus();return}
    if(!Number.isInteger(targetCount)||targetCount<=0){showToast('目标验收资产数必须为正整数');document.getElementById('taskTargetCount').focus();return}
    if(!Number.isFinite(acceptanceScore)||acceptanceScore<0||acceptanceScore>100){showToast('最低质量分必须在 0 到 100 之间');document.getElementById('taskAcceptanceScore').focus();return}
    button.disabled=true;button.textContent='正在创建…';
    try{const task={id:'TASK-'+Date.now(),name,type,scene,nodeIds:nodeId?[nodeId]:[],targetCount,acceptanceScore,owner,deadline,description,status:'待启动',createdAt:new Date().toISOString()},response=await fetch('/api/tasks',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(task)}),data=await response.json();if(!response.ok)throw new Error(data.error||'任务写入服务端失败');const tasks=readStore(storageKey.tasks).filter(item=>item.id!==data.task.id);tasks.unshift(data.task);writeStore(storageKey.tasks,tasks);document.getElementById('modal').classList.remove('show');['taskName','taskScene','taskOwner','taskDeadline','taskDescription'].forEach(id=>document.getElementById(id).value='');document.getElementById('taskTargetCount').value='100';document.getElementById('taskAcceptanceScore').value='90';if(currentPage==='tasks')showPage('tasks');showToast(`采集生产工单已创建：${name}`)}catch(error){showToast(error.message)}finally{button.disabled=false;button.textContent='创建任务'}
  };
  document.getElementById('taskType').addEventListener('change',populateTaskForm);document.getElementById('createBtn').addEventListener('click',populateTaskForm);
  setInterval(()=>{if(!document.hidden)refreshBackgroundJobs()},5000);
  lucide.createIcons();
})();

