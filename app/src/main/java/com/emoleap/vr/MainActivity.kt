package com.emoleap.vr

import android.annotation.SuppressLint
import android.app.Activity
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient

/**
 * 最小 WebView 壳：加载 assets/www 下的 WebXR 页面。
 *
 * 注意：Android WebView 不支持 WebXR 沉浸模式（navigator.xr 为空），
 * 本 APK 只能做 2D 大屏预览；真正的 VR 沉浸请用 PICO 浏览器打开同一页面。
 *
 * 打包前请把下面 gatewayHost 改成你手机热点下网关的局域网 IP
 * （与 S3 的 CONFIG_S3_EMO_GATEWAY_HOST 同网段）。
 */
class MainActivity : Activity() {

    private lateinit var webView: WebView

    // ==== 打包前按实际环境修改 ====
    private val gatewayHost = "192.168.43.1"
    private val gatewayPort = 8000
    private val session = "default"
    // ============================

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        window.decorView.systemUiVisibility =
            View.SYSTEM_UI_FLAG_FULLSCREEN or
                View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY

        webView = WebView(this)
        setContentView(webView)

        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            // file:// 下要加载 ES module，必须放开文件访问，否则 3D 黑屏
            allowFileAccess = true
            allowContentAccess = true
            allowFileAccessFromFileURLs = true
            allowUniversalAccessFromFileURLs = true
            mediaPlaybackRequiresUserGesture = false
            // 页面用 ws:// 明文连接手机网关
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            useWideViewPort = true
            loadWithOverviewMode = true
        }
        webView.webViewClient = WebViewClient()

        // 允许通过 adb 覆盖：adb shell am start -n com.emoleap.vr/.MainActivity --es host 192.168.1.5
        val host = intent.getStringExtra("host") ?: gatewayHost
        val port = intent.getIntExtra("port", gatewayPort)
        val sess = intent.getStringExtra("session") ?: session
        val url = "file:///android_asset/www/index.html?host=$host&port=$port&session=$sess"
        webView.loadUrl(url)
    }

    @Deprecated("Deprecated in API 33")
    override fun onBackPressed() {
        if (::webView.isInitialized && webView.canGoBack()) {
            webView.goBack()
        } else {
            super.onBackPressed()
        }
    }

    override fun onDestroy() {
        if (::webView.isInitialized) {
            webView.destroy()
        }
        super.onDestroy()
    }
}
