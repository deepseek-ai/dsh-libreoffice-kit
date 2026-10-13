# Upgrade to 0.2.0-alpha6

The frame forwarding SDK uses `@deepseek-ai/libreoffice-kit/frame-forwarding` and its `/sdk`, `/verify`, `/browser`, `/electron`, and `/electron/preload` subpaths. The `native-render` paths and old exported names are removed.

1. Replace `native-render` import paths and payload directories with `frame-forwarding`.
2. Replace the `NativeRender` prefix with `FrameForwarding`. Other SDK-specific `Native` prefixes become `FrameForwarding`: for example, `NativeFrameLease` becomes `FrameForwardingFrameLease`, and `sendNativeFrame` becomes `sendFrameForwardingFrame`.
3. Update C/C++ includes from `dsh_render*.h` to `dsh_frame_forwarding*.h`, symbols from `dsh_render_*` to `dsh_frame_forwarding_*`, and constants from `DSH_RENDER_*` to `DSH_FRAME_FORWARDING_*`. Link `libdsh_frame_forwarding_sdk.a` on macOS or `dsh_frame_forwarding_sdk.lib` on Windows. The Node addon is `frame-forwarding.node`.
4. Rebuild native consumers with the alpha6 headers and libraries. Update packaging, pruning and signing inventories to the new filenames. Verify the installed alpha6 exports and exercise producer connection, frame presentation, input and explicit shutdown.

Wire fields, protocol numbers and engine ABI structure versions are unchanged. Windows ARM64 retains the 0.1.5 conversion engine; WASM retains the published 0.2.0-alpha5 package. These retained engines do not use the renamed C SDK.
