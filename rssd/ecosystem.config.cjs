module.exports={apps:[
 {name:'backend',cwd:'/app/apps/backend',script:'dist/apps/backend/src/main.js',node_args:'--experimental-require-module',kill_timeout:20000},
 {name:'frontend',cwd:'/app/apps/frontend',script:'/app/node_modules/next/dist/bin/next',args:'start -p 4200',kill_timeout:20000},
 ...(process.env.RSSD_LABELS_CONFIG&&process.env.RSSD_LABELS_COLLECTION_ENABLED==='1'?[{name:'labels',script:'/usr/bin/flock',interpreter:'none',args:['-n','-F','/config/rssd/labels-worker.lock','node','/app/rssd/labels-worker.cjs'],kill_timeout:240000,restart_delay:60000}]:[]),
 ...(process.env.RSSD_SITE_METRICS_CONFIG&&process.env.RSSD_SITE_METRICS_ENABLED==='1'?[{name:'site-metrics',script:'/usr/bin/flock',interpreter:'none',args:['-n','-F','/config/rssd/site-metrics.lock','node','/app/rssd/site-metrics-worker.cjs'],kill_timeout:120000,restart_delay:60000}]:[]),
 ...(process.env.RSSD_HOT_CONFIG&&process.env.RSSD_HOT_ENABLED==='1'?[{name:'hot',script:'/usr/bin/flock',interpreter:'none',args:['-n','-F','/config/rssd/hot.lock','node','/app/rssd/hot-worker.cjs'],kill_timeout:60000,restart_delay:60000}]:[]),
 ...(process.env.RSSD_SOURCES_PROBE_ENABLED==='1'?[{name:'sources',script:'/usr/bin/flock',interpreter:'none',args:['-n','-F','/config/rssd/sources.lock','node','/app/rssd/sources-worker.cjs'],kill_timeout:60000,restart_delay:60000}]:[]),
 ...(process.env.RSSD_POSTIZ_ORCHESTRATOR_ENABLED==='0'?[]:[{name:'orchestrator',cwd:'/app/apps/orchestrator',script:'dist/apps/orchestrator/src/main.js',node_args:'--experimental-require-module',kill_timeout:30000}])
]};
