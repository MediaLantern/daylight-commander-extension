# Daylight Commander Extension for Google Photos

> This is the companion extension for [Daylight Commander](https://www.medialantern.com/desktop-apps/daylight-commander/), a modern two-panel file manager for the Mac and Windows. It does nothing on its own, so install it only if you are using Daylight Commander.

Supporting Google Photos is tricky because Google's "Photos" API is primitive and can't download or delete items (a skeptic might think this is on purpose to make it harder to get your data out...). This extension drives the "Large Photos" view in your browser, giving Daylight Commander a bridge to make it easy to download and clean up your account.

Extensions can be sources of mistrust, so we open-sourced this to allow curious folks to nose around what we're doing.

## Install

The extension loads as an unpacked folder in Chrome, Brave, or Edge. The [setup page](https://www.medialantern.com/desktop-apps/daylight-commander/extension/) has the same steps:

1. Download the extension at [https://dl.medialantern.com/daylight-commander/extension/latest.zip](https://dl.medialantern.com/daylight-commander/extension/latest.zip) and unzip it.
2. Move the `daylight-commander-extension-<version>` folder somewhere more permanent, such as your Documents folder.
3. Open `brave://extensions`, `chrome://extensions`, or `edge://extensions`, and turn on Developer mode.
4. Click **Load unpacked**, and browse to the `daylight-commander-extension-<version>` folder you saved above.
5. In Daylight Commander, press Cmd+Shift+P (Ctrl+Shift+P on Windows) and copy the pairing token.
6. Open [https://photos.google.com](https://photos.google.com) in a tab.
7. Click the extension's icon, paste the token, and press **Pair**.
8. Click **Go to large items**, then **Scan library**. This will make a list of items the extension can see.
9. Back in Daylight Commander, navigate to `photos://`. You can now use F5/F6 to move/copy items to a local destination (or NAS).

Chromium-based browsers may show a notice about developer mode extensions - you can dismiss it.

To update, download the new zip, load the new folder the same way, and remove the old one from the extensions page.

> NOTE: The extension can't list every item in your account, because Google limits how many items are shown. As you clean up your account, you can re-scan the updated list and the extension will automatically update what's shown in Daylight Commander. If Google ever improves this mechanism, we'll either streamline or eliminate the need for this extension.

## Privacy

The extension is just a bridge between your browser on photos.google.com and Daylight Commander on your workstation. Nothing flows through any other servers (ours or otherwise), and the extension has no analytics of its own. If you've turned on anonymous usage data in Daylight Commander, the app reports that a step of the rescue happened, such as a scan finishing, and never anything about your account or your photos. The app's [privacy page](https://www.medialantern.com/desktop-apps/daylight-commander/privacy/) lists what it reports.

For the curious, the manifest contains a list of permissions. Here's how each is used:

- `downloads`: saving items to your Downloads folder
- `storage`: remembering the pairing token and port between sessions
- `scripting` and `tabs`: driving the Google Photos tab
- `alarms`: polling Daylight Commander for download/deletion requests periodically
- `contentSettings`: letting photos.google.com download multiple files without prompting

## Known Issues

We rely pretty heavily on the Google Photos markup and that's not a contract, so this could break. If we detect that we stop, so you won't lose anything, but we can't predict if/when it'll happen. Feel free to file an Issue here if it stops working for you. If you're more technically-minded, a short (redacted) sample of the DOM for the Large Photos view helps a lot.
