import "@fontsource/unbounded/800.css";
import { RoomExperience } from "~/components/room/experience.tsx";
import { appLinks, profileSameAs, profileTopics, profileUpdatedAt, voiceProducts } from "~/lib/profile.ts";
import {
  defaultSeoDescription,
  homeImageAlt,
  homeTitle,
  pageMeta,
  serializeJsonLd,
  siteName,
  siteUrl,
} from "~/lib/seo.ts";

/** The landing page: the 3D desk (ported from the Next.js app/page.tsx; copy and JSON-LD unchanged). */
export const meta = () =>
  pageMeta({
    title: homeTitle,
    description: defaultSeoDescription,
    imageAlt: homeImageAlt,
    path: "/",
  });

const profilePageId = `${siteUrl}/#profile`;
const personId = `${siteUrl}/#person`;
const websiteId = `${siteUrl}/#website`;

const homeJsonLd = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "ProfilePage",
      "@id": profilePageId,
      url: siteUrl,
      name: siteName,
      description: defaultSeoDescription,
      dateModified: profileUpdatedAt,
      mainEntity: { "@id": personId },
      isPartOf: { "@id": websiteId },
    },
    {
      "@type": "Person",
      "@id": personId,
      name: siteName,
      alternateName: ["Bui Trong Khanh Duy", "Bùi Trọng Khánh Duy", "khanhduyvt"],
      email: "mailto:khanhduyvt0101@gmail.com",
      url: siteUrl,
      description: defaultSeoDescription,
      image: {
        "@type": "ImageObject",
        url: `${siteUrl}/avatar.webp`,
        contentUrl: `${siteUrl}/avatar.webp`,
        width: 1920,
        height: 1920,
        caption: "Portrait of Khanh Duy",
      },
      jobTitle: "Indie App Developer",
      address: {
        "@type": "PostalAddress",
        addressLocality: "Ho Chi Minh City",
        addressCountry: "VN",
      },
      knowsAbout: profileTopics,
      sameAs: profileSameAs,
      mainEntityOfPage: { "@id": profilePageId },
    },
    {
      "@type": "WebSite",
      "@id": websiteId,
      name: siteName,
      url: siteUrl,
      description: defaultSeoDescription,
      inLanguage: "en-US",
      publisher: { "@id": personId },
    },
    {
      "@type": "ItemList",
      name: "Apps and bots by Khanh Duy",
      itemListElement: [...appLinks, ...voiceProducts].map(({ href, label }, index) => ({
        "@type": "ListItem",
        position: index + 1,
        name: label,
        url: href,
      })),
    },
  ],
};

export default function Home() {
  return (
    <>
      <script
        type="application/ld+json"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: JSON-LD is serialized from static profile data and escapes tag starts.
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(homeJsonLd) }}
      />
      <RoomExperience />
    </>
  );
}
