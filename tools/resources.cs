// A built DLL's .js resources, for tools/check-embedded.js: dotnet run --file tools/resources.cs -- <dll> prints one line for
// each, its manifest name, a tab and its bytes in base64. It reads the file's metadata and loads no assembly, so the
// DLL's own references (Jellyfin's) needn't be there. A single-file program (.NET 10): dotnet builds it once, outside
// the repository, and again only when it changes.
#:property PublishAot=false
#:property ImplicitUsings=disable
#:property Nullable=enable
using System;
using System.IO;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;

using var dll = new PEReader(File.OpenRead(args[0]));
var metadata = dll.GetMetadataReader();
var resources = dll.GetSectionData(dll.PEHeaders.CorHeader!.ResourcesDirectory.RelativeVirtualAddress); // never null in a DLL .NET built
foreach (var handle in metadata.ManifestResources)
{
    var resource = metadata.GetManifestResource(handle);
    var name = metadata.GetString(resource.Name);
    // One with an Implementation is in another file, not in this DLL.
    if (!resource.Implementation.IsNil || !name.EndsWith(".js", StringComparison.OrdinalIgnoreCase))
    {
        continue;
    }

    // Its length in four bytes, then its bytes (ECMA-335, II.24.2.4).
    var reader = resources.GetReader((int)resource.Offset, resources.Length - (int)resource.Offset);
    Console.WriteLine($"{name}\t{Convert.ToBase64String(reader.ReadBytes(reader.ReadInt32()))}");
}
