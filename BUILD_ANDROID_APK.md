# How to Build the KashCab Android APK

KashCab can be run as a mobile app in two ways:

## Option 1: Instant PWA Install (No Android Studio required)
1. Open the KashCab website on your Android phone's Chrome browser (or on desktop Chrome/Edge).
2. Tap the **"📲 Install App"** button in the top bar or tap Chrome menu (⋮) -> **"Install app"** / **"Add to Home screen"**.
3. KashCab will install as a standalone native-feeling Android app with full offline support and icon!

---

## Option 2: Build a Standalone .APK using Capacitor & Android Studio

### Prerequisites
- Node.js (already installed)
- [Android Studio](https://developer.android.com/studio) installed on your computer

### Steps to generate APK:

1. Open PowerShell and go to your KashCab folder:
   ```powershell
   cd "c:\Users\HP\Downloads\kashcab"
   ```

2. Install Capacitor packages:
   ```powershell
   npm install @capacitor/core @capacitor/cli @capacitor/android
   ```

3. Initialize and add the Android native platform:
   ```powershell
   npx cap add android
   npx cap sync
   ```

4. Open the Android project in Android Studio:
   ```powershell
   npx cap open android
   ```

5. In Android Studio:
   - Go to **Build** -> **Build Bundle(s) / APK(s)** -> **Build APK(s)**.
   - Once finished, click **locate** to grab your signed/debug `app-debug.apk` file!
