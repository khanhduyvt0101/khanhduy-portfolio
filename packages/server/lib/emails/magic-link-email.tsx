import { Body, Button, Container, Head, Heading, Html, Preview, Text } from "@react-email/components";

/** Sign-in link email. Keep it plain: one button, the raw link as a fallback, no tracking pixels. */
export function MagicLinkEmail(props: { url: string; productName: string }) {
  return (
    <Html lang="en">
      <Head />
      <Preview>{`Your ${props.productName} sign-in link`}</Preview>
      <Body style={{ fontFamily: "system-ui, sans-serif", backgroundColor: "#ffffff" }}>
        <Container style={{ maxWidth: 480, padding: "24px" }}>
          <Heading as="h1" style={{ fontSize: 20 }}>
            Sign in to {props.productName}
          </Heading>
          <Text>This link signs you in and expires in 15 minutes. If you did not ask for it, ignore this email.</Text>
          <Button
            href={props.url}
            style={{ backgroundColor: "#111111", color: "#ffffff", padding: "10px 16px", borderRadius: 8 }}
          >
            Sign in
          </Button>
          <Text style={{ fontSize: 12, color: "#666666" }}>Or paste this link into your browser: {props.url}</Text>
        </Container>
      </Body>
    </Html>
  );
}
