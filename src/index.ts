import { AtpAgent, RichText } from "@atproto/api";
import ogs from "open-graph-scraper";
import { execa } from "execa";

export interface CrosspostAuth {
  bsky?: BskyAuth;
  mastodon?: MastodonAuth;
}

export interface BskyAuth {
  identifier: string;
  password: string;
}

export interface MastodonAuth {
  host: string;
  username: string;
  accessToken: string;
}

export interface Post {
  content: string;
  media: {
    contentType?: string;
    height?: number;
    width?: number;
    buffer: ArrayBuffer;
    alt: string;
  }[];
}

// from discordeno
export interface Attachment {
  /** Name of file attached */
  filename: string;
  /** The title of the file */
  title?: string;
  /** The attachment's [media type](https://en.wikipedia.org/wiki/Media_type) */
  contentType?: string;
  /** Size of file in bytes */
  size: number;
  /** Source url of file */
  url: string;
  /** A proxied url of file */
  proxyUrl: string;
  /** Attachment id */
  id: bigint;
  /** description for the file (max 1024 characters) */
  description?: string;
  /** Height of file (if image) */
  height?: number;
  /** Width of file (if image) */
  width?: number;
  /** whether this attachment is ephemeral. Ephemeral attachments will automatically be removed after a set period of time. Ephemeral attachments on messages are guaranteed to be available as long as the message itself exists. */
  ephemeral?: boolean;
  /** The duration of the audio file for a voice message */
  duration_secs?: number;
  /** A base64 encoded bytearray representing a sampled waveform for a voice message */
  waveform?: string;
}

interface Message {
  attachments?: Attachment[];
  content: string;
}

export async function messageCreate(auth: CrosspostAuth, message: Message) {
  const media = await Promise.all(
    (message.attachments || [])?.map(async (attachment) => {
      const res = await fetch(attachment.url);
      const buffer = await res.arrayBuffer();
      return {
        contentType: attachment.contentType,
        width: attachment.width,
        height: attachment.height,
        buffer,
        alt: attachment.description || attachment.filename,
      };
    }),
  );
  const post: Post = {
    content: message.content,
    media,
  };

  const actions: [string, Promise<string>][] = [];
  if (auth.bsky) {
    actions.push(["bsky", bsky(auth.bsky, post)]);
  }
  if (auth.mastodon) {
    actions.push(["mastodon", mastodon(auth.mastodon, post)]);
  }

  const results = await Promise.all(
    actions.map(async ([name, promise]) => {
      const result = await promise.catch((e) => e);
      return `${name}: ${result}`;
    }),
  );
  const content = results.join("\n");

  console.log(content);
}

export async function bsky(auth: BskyAuth, post: Post) {
  const aptAgent = new AtpAgent({
    service: "https://bsky.social",
  });
  console.log(auth);
  await aptAgent.login(auth);

  const rt = new RichText({ text: post.content });
  await rt.detectFacets(aptAgent);

  const images = await Promise.all(
    post.media.map(async (m) => {
      const resized = await execa({
        input: new Uint8Array(m.buffer),
        encoding: "buffer",
      })`convert - -define jpeg:extent=900kb -`;

      if (!(resized.stdout instanceof Uint8Array)) {
        throw new Error("invalid convert output");
      }
      const res = await aptAgent.uploadBlob(new Uint8Array(resized.stdout));
      return { image: res.data.blob, alt: m.alt };
    }),
  );

  const hasImages = images.length > 0;
  const embed = hasImages
    ? {
        $type: "app.bsky.embed.images",
        images,
      }
    : await bskyOgp(aptAgent, rt).catch((e) => {
        console.error(e);
        return undefined;
      });

  const { uri } = await aptAgent.post({
    text: rt.text,
    facets: rt.facets,
    embed,
  });
  // https://github.com/bluesky-social/atproto/discussions/2523
  const [_did, _collection, rkey] = uri.replace("at://", "").split("/");
  return `https://bsky.app/profile/${auth.identifier}/post/${rkey}`;
}

async function bskyOgp(agent: AtpAgent, rt: RichText) {
  let ogUri: string | null = null;
  rt.facets?.find((facet) =>
    facet.features.find((feature) => {
      // @ts-expect-error fixme
      if (typeof feature.uri === "string" && URL.canParse(feature.uri)) {
        // @ts-expect-error fixme
        ogUri = feature.uri;
        return true;
      }
      return false;
    }),
  );

  if (!ogUri) return undefined;
  const og = await ogs({
    url: ogUri,
    fetchOptions: {
      headers: {
        "User-Agent": "Robin Bot OGP Fetcher",
      },
    },
  });
  if (og.error) throw new Error("failed to fetch ogp");

  const ogImage = og.result.ogImage?.[0];
  if (!ogImage?.url)
    return {
      $type: "app.bsky.embed.external",
      external: {
        uri: ogUri,
        title: og.result.ogTitle,
        description: og.result.ogDescription,
      },
    };

  const ogImageRes = await fetch(ogImage.url);
  const ogImageBuffer = await ogImageRes.arrayBuffer();
  const uploadRes = await agent.uploadBlob(new Uint8Array(ogImageBuffer));

  return {
    $type: "app.bsky.embed.external",
    external: {
      uri: ogUri,
      thumb: {
        $type: "blob",
        ref: uploadRes.data.blob.ref,
        mimeType: uploadRes.data.blob.mimeType,
        size: uploadRes.data.blob.size,
      },
      title: og.result.ogTitle,
      description: og.result.ogDescription || og.result.ogTitle,
    },
  };
}

export async function mastodon(auth: MastodonAuth, post: Post) {
  const mediaUrl = `https://${auth.host}/api/v2/media`;

  const headers = {
    Authorization: `Bearer ${auth.accessToken}`,
  };
  const mediaIds = await Promise.all(
    post.media.map(async (m) => {
      const data = new FormData();
      data.append("file", new Blob([m.buffer]));
      data.append("description", m.alt);
      const res = await fetch(mediaUrl, {
        method: "POST",
        headers,
        body: data,
      });
      const content = await res.json();
      return content.id;
    }),
  );

  const statusesUrl = `https://${auth.host}/api/v1/statuses`;
  const data = new FormData();
  data.append("status", post.content);
  mediaIds.forEach((media) => {
    data.append("media_ids[]", media);
  });

  const res = await fetch(statusesUrl, {
    method: "POST",
    headers,
    body: data,
  });
  const content = await res.json();

  if (content.error) {
    throw new Error(content.error);
  }

  // https://null.ptr.fm/@yue/113719232846116510
  return `https://${auth.host}/@${auth.username}/${content.id}`;
}
