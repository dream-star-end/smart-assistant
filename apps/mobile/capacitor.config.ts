export interface MobileCapacitorConfig {
  appId: string
  appName: string
  webDir: string
  server: {
    androidScheme: 'https' | 'http'
    iosScheme: string
    cleartext: boolean
  }
  plugins: {
    App: {
      urlScheme: string
      deepLinkCallbackUrl: string
    }
    CapacitorHttp: {
      enabled: boolean
    }
  }
}

const config: MobileCapacitorConfig = {
  appId: 'chat.claudeai.clarvy',
  appName: 'Clarvy',
  webDir: '../../packages/web-react/dist',
  server: {
    androidScheme: 'https',
    iosScheme: 'capacitor',
    cleartext: false,
  },
  plugins: {
    App: {
      urlScheme: 'openclaude',
      deepLinkCallbackUrl: 'openclaude://auth/callback',
    },
    CapacitorHttp: {
      enabled: false,
    },
  },
}

export default config
