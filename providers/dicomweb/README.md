# @libredb/provider-dicomweb

`@libredb/provider-dicomweb` is the LibreDB Studio provider for DICOMweb archive.
It reads what an archive of medical images says about them over DICOMweb™, the web services of the DICOM® standard: searches of studies, series and instances, and their metadata, and it writes nothing.
DICOM® is the registered trademark of the National Electrical Manufacturers Association for its Standards publications relating to digital communications of medical information.
It has been run against Orthanc 1.13.1 and dcm4chee-arc 5.36.0.
What is searched for stands in the address of a request, so names and numbers of patients stand in the access log of the archive and of every proxy on the way.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/dicomweb.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/dicomweb/docs/dicomweb.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
The words of the elements are those of pydicom 3.0.2, which takes them from edition 2024c of the standard.
