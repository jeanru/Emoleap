// 顶层构建脚本：只声明插件版本，具体配置在 app/build.gradle.kts。
plugins {
    // 兼容 Android Studio Flamingo (2022.2.1)：AGP 8.0 + Gradle 8.0
    id("com.android.application") version "8.0.2" apply false
    id("org.jetbrains.kotlin.android") version "1.8.22" apply false
}
