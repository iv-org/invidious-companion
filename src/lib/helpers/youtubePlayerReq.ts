import { ApiResponse, Innertube } from "youtubei.js";
import NavigationEndpoint from "youtubei.js/NavigationEndpoint";
import type { TokenMinter } from "../jobs/potoken.ts";

import type { Config } from "./config.ts";
import { getFetchClient } from "./getFetchClient.ts";

function callWatchEndpoint(
    videoId: string,
    innertubeClient: Innertube,
    innertubeClientType: string,
    contentPoToken: string,
) {
    const watch_endpoint = new NavigationEndpoint({
        watchEndpoint: {
            videoId: videoId,
            // Allow companion to gather sensitive content videos like
            // `VuSU7PcEKpU`
            racyCheckOk: true,
            contentCheckOk: true,
        },
    });

    return watch_endpoint.call(
        innertubeClient.actions,
        {
            playbackContext: {
                contentPlaybackContext: {
                    vis: 0,
                    splay: false,
                    lactMilliseconds: "-1",
                    signatureTimestamp: innertubeClient.session.player
                        ?.signature_timestamp,
                },
            },
            serviceIntegrityDimensions: {
                poToken: contentPoToken,
            },
            client: innertubeClientType,
        },
    );
}

// visionOS client (as yt-dlp 2026.12): returns plain googlevideo URLs that need neither
// a PO token nor JS deciphering, and that stay valid past the initial playback window (seeking).
// Every format must carry a plain URL: the visionOS response is used
// without deciphering.
function hasOnlyPlainUrls(formats: unknown): boolean {
    return Array.isArray(formats) && formats.length > 0 &&
        formats.every((f) => typeof f?.url === "string");
}

async function visionosPlayerReq(
    innertubeClient: Innertube,
    videoId: string,
    config: Config,
): Promise<ApiResponse | null> {
    try {
        const visitorData =
            innertubeClient.session.context.client.visitorData ?? "";
        // configured client: honours networking.proxy / ipv6_block
        const fetchClient = getFetchClient(config);
        const res = await fetchClient(
            "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "X-YouTube-Client-Name": "101",
                    "X-YouTube-Client-Version": "1.02",
                    "X-Goog-Visitor-Id": visitorData,
                    "User-Agent":
                        "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
                    "Origin": "https://www.youtube.com",
                },
                body: JSON.stringify({
                    context: {
                        client: {
                            clientName: "VISIONOS",
                            clientVersion: "1.02",
                            deviceMake: "Apple",
                            deviceModel: "RealityDevice17,1",
                            osName: "visionOS",
                            osVersion: "26.5.23O471",
                            hl: "en",
                            visitorData,
                        },
                    },
                    videoId,
                    contentCheckOk: true,
                    racyCheckOk: true,
                }),
                signal: AbortSignal.timeout(10000),
            },
        );
        if (!res.ok) return null;
        const data = await res.json();
        if (
            data?.playabilityStatus?.status !== "OK" ||
            !hasOnlyPlainUrls(data?.streamingData?.adaptiveFormats) ||
            !(data?.streamingData?.formats ?? []).every(
                (f: { url?: unknown }) => typeof f?.url === "string",
            )
        ) return null;
        data.__visionos = true;
        return { success: true, status_code: 200, data } as ApiResponse;
    } catch (err) {
        console.log("[WARNING] visionOS player request failed", err);
        return null;
    }
}

export const youtubePlayerReq = async (
    innertubeClient: Innertube,
    videoId: string,
    config: Config,
    tokenMinter: TokenMinter,
    // PO token validation must exercise the token, so it skips visionOS
    skipVisionos = false,
): Promise<ApiResponse> => {
    const innertubeClientOauthEnabled = config.youtube_session.oauth_enabled;

    if (!innertubeClientOauthEnabled && !skipVisionos) {
        const vo = await visionosPlayerReq(
            innertubeClient,
            videoId,
            config,
        );
        if (vo) return vo;
        console.log("[WARNING] visionOS client gave no URLs, using default clients");
    }

    let innertubeClientUsed = "WEB";
    if (innertubeClientOauthEnabled) {
        innertubeClientUsed = "TV";
    }

    const contentPoToken = await tokenMinter(videoId);

    const youtubePlayerResponse = await callWatchEndpoint(
        videoId,
        innertubeClient,
        innertubeClientUsed,
        contentPoToken,
    );

    // Check if the first adaptive format URL is undefined, if it is then fallback to multiple YT clients

    if (
        !innertubeClientOauthEnabled &&
        youtubePlayerResponse.data.streamingData &&
        youtubePlayerResponse.data.streamingData.adaptiveFormats[0].url ===
            undefined
    ) {
        console.log(
            "[WARNING] No URLs found for adaptive formats. Falling back to other YT clients.",
        );
        const innertubeClientsTypeFallback = [
            "TV_SIMPLY",
            "ANDROID_VR",
            "MWEB",
        ];

        for await (const innertubeClientType of innertubeClientsTypeFallback) {
            console.log(
                `[WARNING] Trying fallback YT client ${innertubeClientType}`,
            );
            const youtubePlayerResponseFallback = await callWatchEndpoint(
                videoId,
                innertubeClient,
                innertubeClientType,
                contentPoToken,
            );
            if (
                youtubePlayerResponseFallback.data.streamingData && (
                    youtubePlayerResponseFallback.data.streamingData
                        .adaptiveFormats[0].url ||
                    youtubePlayerResponseFallback.data.streamingData
                        .adaptiveFormats[0].signatureCipher
                )
            ) {
                const fallbackFormats =
                    youtubePlayerResponseFallback.data.streamingData.formats;
                if (fallbackFormats?.length) {
                    youtubePlayerResponse.data.streamingData.formats =
                        fallbackFormats;
                }
                youtubePlayerResponse.data.streamingData.adaptiveFormats =
                    youtubePlayerResponseFallback.data.streamingData
                        .adaptiveFormats;
                break;
            }
        }
    }

    return youtubePlayerResponse;
};
