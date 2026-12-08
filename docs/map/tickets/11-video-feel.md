# Timing in stills mode

An Orca screenshot records a state. To convey how a sequence unfolded, each captured frame carries its acquisition time. The exporter caps idle holds and keeps captions visible between labelled frames. The optional fixed-rate export gives each frame equal time.

For browser tabs the recorder also observes pointer and input events. It uses their page coordinates to draw an eased cursor and click rings during export. Window and supplied-file captures can play without a synthetic cursor. The [smooth recorder](13-smooth-recording.md) streams a separate browser for interactions where the movement between screenshots matters.
