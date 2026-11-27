// LibreOffice Core bce0998afefdbc355585ca324285661a2170ba77
// Unmodified excerpts used to apply the Windows media callback patch.
/*
 * This file is part of the LibreOffice project.
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 *
 * This file incorporates work covered by the following license notice:
 *
 *   Licensed to the Apache Software Foundation (ASF) under one or more
 *   contributor license agreements. See the NOTICE file distributed
 *   with this work for additional information regarding copyright
 *   ownership. The ASF licenses this file to you under the Apache
 *   License, Version 2.0 (the "License"); you may not use this file
 *   except in compliance with the License. You may obtain a copy of
 *   the License at http://www.apache.org/licenses/LICENSE-2.0 .
 */
#include <com/sun/star/media/XPlayer.hpp>

#include <cppuhelper/compbase.hxx>
#include <cppuhelper/basemutex.hxx>
#include <systools/win32/comtools.hxx>


namespace avmedia::win {

enum PlayerState
{
    Closed = 0,     // No session.
    Started,        // Session is playing a file.

// Unrelated Core definitions omitted.

    {
        (*ppT)->Release();
        *ppT = nullptr;
    }
}

typedef ::cppu::WeakComponentImplHelper< css::media::XPlayer,
                                         css::lang::XServiceInfo > Player_BASE;

class Player : public IMFPMediaPlayerCallback,
               public cppu::BaseMutex,
               public Player_BASE,
               public sal::systools::CoInitializeGuard
{
public:

    explicit Player();

// Unrelated Core definitions omitted.

    const UINT32  GetVideoWidth() const { return mnFrameWidth; }
    const UINT32  GetVideoHeight() const { return mnFrameHeight; }

    // Error handling
    void ShowErrorMessage(HRESULT hr, bool bPopUpWin);

    // IUnknown methods
    STDMETHODIMP QueryInterface(REFIID iid, void** ppv);
    STDMETHODIMP_(ULONG) AddRef();
    STDMETHODIMP_(ULONG) Release();

    // IMFPMediaPlayerCallback methods
    void STDMETHODCALLTYPE OnMediaPlayerEvent(MFP_EVENT_HEADER* pEventHeader);

    // Window message handlers
    void    OnClose(HWND hwnd);
    void    OnPaint(HWND hwnd);
    void    OnSize(HWND hwnd, UINT state, int cx, int cy);

// Unrelated Core definitions omitted.


    // ::cppu::OComponentHelper
    virtual void SAL_CALL disposing() override;

private:

    long                    m_cRef;          // Reference count.
    OUString                maURL;
    float                   mnUnmutedVolume;
    HWND                    mnFrameWnd;
    BOOL                    mbMuted;
    bool                    mbLooping;
    bool                    mbAutoPlayBack;
    UINT32                  mnFrameWidth;
    UINT32                  mnFrameHeight;
    IMFPMediaPlayer*        g_pPlayer;      // The MFPlay player object.
    BOOL                    g_bHasVideo;
    BOOL                    g_bHasAudio;
    PlayerState             m_state;
};

} // namespace avmedia::win
