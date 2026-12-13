# The web deploy script still builds the release bundle itself

The web deploy script still builds the release bundle itself (the release id is baked in); step `outputs` only
make the deploy gate rebuild when a bundle is missing.
