# Media input

Host requirements: Linux with unprivileged Bubblewrap, `ldd`, `prlimit`, `ffprobe` and FFmpeg including WebP support. Validation runs in an isolated process with no network. For bounded decoding, images are limited to 16,777,216 pixels and video frames to 8,847,360 pixels. Unavailable decoders and files that exceed resource limits fail closed.

In provider settings, **Refresh models**, select a model and save. Image and video inputs have separate Auto, Enabled and Disabled settings per model. Auto requires explicit input metadata. On loopback, Flo also checks the active model's `/props` when advertised by the inference server. Override only for providers that accept the formats below. Refresh after changing the model served at an existing address. Share the model again to update paired devices.

Use the attachment button, drop files or paste an image. Review and remove draft previews before sending. Chat, Plan and Agent use the same limits. Each message accepts up to four JPEG, PNG or WebP images (10 MiB each) and one MP4 or WebM video (25 MiB, up to 60 seconds). Flo checks file contents and re-encodes images to discard metadata. Check videos for sensitive content and metadata before uploading.

Uploads go directly to the host on selection through a separate binary route. Removing a draft or clearing a conversation does not erase the stored file. Flo stores content-addressed files in private backend state outside the workspace, with oldest-first eviction at 1 GiB. Media is unencrypted at rest. Browser history contains references. The host checks ownership on fetch and inference. A new paired session cannot retrieve an earlier session's attachments. Conversation history does not sync across devices.

The selected provider receives compatible attachments from the retained conversation, including when you switch models or retry. An image is sent as `image_url` with a data URL and a video as `input_video` with base64 `data`. Video is sent whole. Flo rejects unsupported new attachments. Incompatible or unavailable history becomes short text placeholders. Reattach missing media before retrying. Summaries always receive placeholders. Inspector, usage accounting and checkpoints do not receive inline files.

Media estimates add 1,024 tokens per image and 512 per started second of video. Actual token counts depend on the provider; reported usage calibrates subsequent estimates. A single provider request can include up to 128 MiB of retained media before encoding. Compact or start a new conversation if necessary.

The store also limits the index to 16,384 distinct files and 128 owners per file. Video validation accepts a single video track with at most one audio track. Browser playback and provider decoding depend on codec support. Videos retain their original metadata and any embedded audio.

The media store is unavailable to workspace tools. Flo does not generate media, transcribe audio or send standalone audio input.
