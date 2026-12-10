<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import { getAuthToken } from './api'
import AuthView from './components/AuthView.vue'
import DashboardView from './components/DashboardView.vue'

const pathname = ref(window.location.pathname)
const page = computed(() => pathname.value === '/register' ? 'register' : pathname.value === '/login' ? 'login' : 'dashboard')

const authPaths = new Set(['/login', '/register'])
function navigate(path) {
  if (!authPaths.has(path) && !getAuthToken()) path = '/login'
  window.history.pushState({}, '', path)
  pathname.value = path
}

function onPopstate() {
  const path = window.location.pathname
  if (!authPaths.has(path) && !getAuthToken()) navigate('/login')
  else pathname.value = path
}
window.addEventListener('popstate', onPopstate)
onBeforeUnmount(() => window.removeEventListener('popstate', onPopstate))

if (page.value === 'dashboard' && !getAuthToken()) navigate('/login')
</script>

<template>
  <AuthView v-if="page !== 'dashboard'" :mode="page" @navigate="navigate" />
  <DashboardView v-else @navigate="navigate" />
</template>
