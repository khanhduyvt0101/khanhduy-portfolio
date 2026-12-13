# Feedback clients

the report widget was seen in headless Chrome only (no Safari) and the macOS form only as a
rendered image (no app launch); no client sent to a running `services/feedback` (fakes only); the iOS and Android
FeedbackKit screens never opened on a Simulator or device (UI smoke not run; snapshot tests not imported), their
share extension/target, voice and FCM modules were never wired into a product build, push "fixed" never ran; the Discord
`/feedback` modal never ran against Discord; the macOS pending-file retry ran only in unit tests.
