import { createApp } from 'vue'

import App from './App.vue'
import router from './router'
import './styles/global.css'
import { setupAutoSync } from './utils/offline-queue'
import { initSwUpdater } from './utils/sw-updater'

const app = createApp(App)
app.use(router)
app.mount('#app')

// 注册 PWA Service Worker 并接管版本切换协调
initSwUpdater()

// 启动离线自动同步
setupAutoSync()